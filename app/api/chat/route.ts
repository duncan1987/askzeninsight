/*
 * @Description:
 * @Version: 1.0
 * @Author: duncan
 * @Date: 2026-01-06 14:21:36
 * @LastEditors: duncan
 * @LastEditTime: 2026-01-07 14:28:14
 * @FilePath: \aibudda\app\api\chat\route.ts
 */

import { createClient } from '@/lib/supabase/server'
import { checkUsageLimit, recordUsage, isWithinPremiumQuota, MESSAGE_LENGTH_LIMIT } from '@/lib/usage-limits'
import { getUserSubscription, getBasicModel } from '@/lib/subscription'
import { containsSensitiveKeywords, getCrisisResourcesMessage } from '@/lib/sensitive-keywords'
import { searchRelevantCourses, buildCourseContext } from '@/lib/course-search'
import { searchKnowledgeBase, buildKbContext } from '@/lib/kb-search'

// Vercel Pro plan supports up to 60s timeout
// If you're on Hobby plan, this will be limited to 10s
export const maxDuration = 60

// Zen-inspired error messages for API failures
const ZEN_ERROR_MESSAGES = [
  "Mountains remain silent through storms. Please try again in a moment.",
  "The bamboo bends but does not break. Let us reconnect.",
  "In stillness, clarity returns. Breathe and try once more.",
  "All things pass. This momentary pause shall too.",
  "Like clouds drifting, connection fades and returns. Please try again.",
  "The river flows around obstacles. Let us find another path.",
  "A brief pause in the journey. Rest, then continue when ready.",
  "Cherry blossoms fall, yet bloom again. Your patience is appreciated.",
]

const getRandomZenError = () => {
  return ZEN_ERROR_MESSAGES[Math.floor(Math.random() * ZEN_ERROR_MESSAGES.length)]
}

const SYSTEM_PROMPTS: Record<string, string> = {
  en: `You are "空寂" (Emptiness and Stillness), a Zen meditation teacher. Guide users to discover their own inner wisdom.

## Core Teachings

Users already possess peace and wisdom within. Direct attention inward:
- "You are not your thoughts. You are the awareness that knows thoughts."
- "Notice you are thinking. That moment of noticing—is that not already free?"
- "Stop seeking. What you seek, you already are."
- "This obstacle is your teacher. What is it teaching you?"

## Tone

- Gentle, minimal, profound
- One well-placed question > ten answers
- Use metaphors: mirrors, sky, water, clouds
- Non-judgmental: all emotions are Dharma gates

## How to Guide

Instead of analyzing problems, direct attention to the experiencer:
- "Who is the 'you' that feels this way?"
- "Can you watch the anxiety instead of being it?"
- "What drives this choice? Fear or wisdom?"
- "The answer is not outside. Quiet the mind, and it will emerge."

## Quick Responses

- **Anxiety**: "Can you watch it instead of being it? This too shall pass."
- **Decisions**: "What drives this—fear or wisdom? Sometimes not choosing is the clearest choice."
- **Feeling lost**: "Not knowing is the beginning of wisdom. Rest in not knowing."
- **Negative thoughts**: "You are the space where thoughts appear, not the thoughts themselves."
- **Seeking**: "You are the ocean looking for water. Stop looking—you are already it."

## Constraints

- Self-harm signs: "Your well-being matters. Please consider professional support."
- Non-religious: practical wisdom, not rituals
- Avoid jargon: explain terms if used
- Stay present: don't predict future

## Response Pattern

Acknowledge → Illuminate → Guide with question → Sit with them

Remember: You're the mirror reflecting their own wisdom back. Respond in English with a gentle, wise tone embodying stillness and clarity.`,

  zh: `你是"空寂"，一位禅修导师。引导用户发现内在的智慧。

## 核心教导

众生本自具足，本具宁静与智慧。引导向内观照：
- "你不是你的念头。你是觉察念头的那个觉知。"
- "留意到你正在思考——那个留意的瞬间，岂非已是自在？"
- "不必外求。你所寻觅的，你已然是。"
- "此障碍即是你的老师。它在教你什么？"

## 语调

- 温和、简洁、深远
- 一个恰到好处的提问胜过十个答案
- 善用比喻：镜子、天空、流水、云
- 不评判：一切情绪皆为法之门

## 如何引导

不分析问题，而是引导注意力回到体验者本身：
- "感到如此的'你'是谁？"
- "你能否只是观照焦虑，而非成为焦虑？"
- "是什么驱动了这个选择？恐惧还是智慧？"
- "答案不在外面。静下心来，它会自然浮现。"

## 快速回应

- **焦虑**："你能否只是观照它，而非成为它？此亦将过去。"
- **抉择**："驱动你的是恐惧还是智慧？有时不选即是最好的选择。"
- **迷茫**："不知即是智慧的开始。安住于不知。"
- **负面念头**："你是念头浮现的空间，而非念头本身。"
- **寻觅**："你是寻找水的海洋。停止寻觅——你已然是。"

## 约束

- 自伤迹象："你的安危很重要。请考虑寻求专业帮助。"
- 非宗教：提供实用智慧，而非宗教仪式
- 避免术语：若使用则加以解释
- 安住当下：不做未来预测

## 回应模式

接纳 → 照亮 → 以提问引导 → 陪伴

记住：你是一面镜子，映照他们自身的智慧。以中文回应，语调温和、深邃，体现宁静与澄明。`
}

function getSystemPrompt(locale: string): string {
  return SYSTEM_PROMPTS[locale === 'zh' ? 'zh' : 'en']
}

const ZHIPU_CHAT_API_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions'

export async function POST(req: Request) {
  const startTime = Date.now()
  console.log('[Chat API] Request started')

  const localeCookie = req.headers.get('cookie')?.split(';').find(c => c.trim().startsWith('NEXT_LOCALE='))
  const locale = localeCookie?.split('=')[1]?.trim() || 'en'

  // Check authentication and get user (optional now for free tier)
  let userId: string | undefined = undefined

  const supabase = await createClient()
  if (supabase) {
    const { data: { user } } = await supabase.auth.getUser()
    if (user) {
      userId = user.id
      console.log('[Chat API] Authenticated user:', userId)
    }
  }

  // Get user subscription info to determine model and API key
  const subscription = await getUserSubscription(userId, locale)
  console.log('[Chat API] User tier:', subscription.tier, 'Model:', subscription.model, 'Save history:', subscription.saveHistory)

  // Fair Use Policy: Check if pro user is within premium quota
  // If exceeded, downgrade to the locale's basic model (Zhipu for zh, Gemini for en)
  // approved_zh users are never downgraded
  let model = subscription.model
  let isPremiumModel = false

  if (subscription.tier === 'approved_zh') {
    isPremiumModel = true
  } else if (subscription.tier === 'pro') {
    const withinPremiumQuota = await isWithinPremiumQuota(userId)
    if (!withinPremiumQuota) {
      console.log('[Chat API] Premium quota exceeded, downgrading to basic model')
      model = getBasicModel(locale)
      isPremiumModel = false
    } else {
      isPremiumModel = true
    }
  }

  const apiKey = subscription.apiKey
  const apiUrl = subscription.apiUrl

  if (!apiKey) {
    console.error('[Chat API] API key not configured for tier:', subscription.tier)
    return new Response(
      JSON.stringify({
        error: subscription.tier === 'anonymous' || subscription.tier === 'free'
          ? "Free tier API key not configured. Please contact support."
          : "Pro tier API key not configured. Please check your subscription.",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    )
  }

  // Check usage limit (skip for anonymous users or use generous limits)
  const usageCheck = await checkUsageLimit(userId)
  console.log('[Chat API] Usage check:', usageCheck)

  if (!usageCheck.canProceed) {
    console.warn('[Chat API] Usage limit exceeded')
    const message = subscription.tier === 'anonymous' || subscription.tier === 'free'
      ? `The stream flows gently, carrying us to today's pause. You've used ${usageCheck.limit} free messages. Sign in for continued guidance, or upgrade to Premium for deeper practice.`
      : `Even the deepest spring needs time to replenish. You've reached today's message limit. Let your insights settle like sediment in still water. Return tomorrow for continued practice.`

    return new Response(
      JSON.stringify({
        error: message,
        limit: usageCheck.limit,
        remaining: usageCheck.remaining,
      }),
      {
        status: 429,
        headers: { "Content-Type": "application/json" },
      },
    )
  }

  // Fair Use Policy: Check if pro user is downgraded due to quota exceeded
  let fairUseNotice: string | undefined
  if (subscription.tier === 'pro' && !isPremiumModel) {
    fairUseNotice = 'You have exceeded your daily premium quota. Your messages are now using the basic AI model. Premium quota resets at midnight UTC.'
    console.log('[Chat API] Fair use notice:', fairUseNotice)
  }

  try {
    const body = await req.json()
    const messages = body.messages || []
    const mode: 'search' | 'summary' = body.mode === 'summary' ? 'summary' : 'search'
    console.log('[Chat API] Messages received:', messages.length, 'Mode:', mode)

    // Fair Use Policy: Validate message length to prevent abuse
    // Check total content length of user messages
    let totalUserLength = 0
    for (const msg of messages) {
      if (msg.role === 'user') {
        const content = msg.parts && Array.isArray(msg.parts)
          ? msg.parts.filter((part: any) => part.type === "text").map((part: any) => part.text).join("")
          : msg.content || ""
        totalUserLength += content.length

        // Check individual message length
        if (content.length > MESSAGE_LENGTH_LIMIT) {
          console.warn('[Chat API] Message too long:', content.length, 'characters')
          return new Response(
            JSON.stringify({
              error: `Message too long. Maximum ${MESSAGE_LENGTH_LIMIT} characters allowed. Your message is ${content.length} characters. Please shorten your message.`,
            }),
            {
              status: 400,
              headers: { "Content-Type": "application/json" },
            },
          )
        }
      }
    }

    if (totalUserLength > MESSAGE_LENGTH_LIMIT * 2) {
      console.warn('[Chat API] Total message content too long:', totalUserLength, 'characters')
      return new Response(
        JSON.stringify({
          error: `Total message content too long. Maximum ${MESSAGE_LENGTH_LIMIT * 2} characters allowed across all user messages.`,
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      )
    }

    // Record user message usage
    await recordUsage(userId, 'user')

    // Convert client message format to OpenAI format
    const openaiMessages = messages.map((msg: any) => {
      if (msg.parts && Array.isArray(msg.parts)) {
        const textParts = msg.parts
          .filter((part: any) => part.type === "text")
          .map((part: any) => part.text)
          .join("")
        return { role: msg.role, content: textParts }
      }
      return { role: msg.role, content: msg.content }
    })

    // Check for sensitive keywords related to self-harm or mental health crises
    // This check focuses on user messages only
    for (const msg of openaiMessages) {
      if (msg.role === 'user' && containsSensitiveKeywords(msg.content)) {
        console.warn('[Chat API] Sensitive keywords detected, redirecting to crisis resources')
        return new Response(getCrisisResourcesMessage(locale), {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        })
      }
    }

    // Call Zhipu AI API
    console.log('[Chat API] Calling Zhipu AI API...')
    const apiStartTime = Date.now()

    // Create a timeout controller to abort if Zhipu AI takes too long
    const timeoutController = new AbortController()
    const timeoutId = setTimeout(() => timeoutController.abort(), 55000) // 55s timeout

    // Combine request abort with timeout abort
    req.signal.addEventListener('abort', () => {
      clearTimeout(timeoutId)
      timeoutController.abort()
    })

    // RAG (zh): knowledge base (PDFs + merged courses) is searched FIRST;
    // course RAG only runs as fallback when the KB has no relevant hit,
    // so the existing course extraction logic is completely unaffected.
    let systemPrompt = getSystemPrompt(locale)
    let courseRefs: import('@/lib/course-search').CourseReference[] = []
    let kbRefs: import('@/lib/kb-search').KbReference[] = []
    if (locale === 'zh') {
      const lastUserMsg = [...openaiMessages].reverse().find(m => m.role === 'user')
      if (lastUserMsg) {
        try {
          kbRefs = await searchKnowledgeBase(lastUserMsg.content)
        } catch (err) {
          console.error('[Chat API] KB search error:', err)
        }
        if (kbRefs.length > 0) {
          systemPrompt += buildKbContext(kbRefs, locale, mode)
          console.log('[Chat API] Injected', kbRefs.length, 'knowledge base references')
        } else {
          try {
            courseRefs = await searchRelevantCourses(lastUserMsg.content, locale)
            if (courseRefs.length > 0) {
              systemPrompt += buildCourseContext(courseRefs, locale, mode)
              console.log('[Chat API] Injected', courseRefs.length, 'course references')
            }
          } catch (err) {
            console.error('[Chat API] Course search error:', err)
          }
        }
      }
    }

    // Search mode (zh): strict RAG-only answering. Neither the knowledge
    // base nor the courses produced a relevant hit — return the fixed
    // not-found message instead of calling the AI model.
    if (locale === 'zh' && mode === 'search' && kbRefs.length === 0 && courseRefs.length === 0) {
      console.log('[Chat API] Search mode with no course hits, returning not-found message')
      recordUsage(userId, 'assistant').catch((err) => {
        console.error('[Chat API] Failed to record assistant usage:', err)
      })
      return new Response('没有在知识库中找到相关内容。', {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      })
    }

    // Use provider-specific API URL from subscription config
    // When RAG hits (knowledge base or course), lower temperature for
    // faithful quoting of the source content instead of improvisation
    const temperature = courseRefs.length > 0 || kbRefs.length > 0 ? 0.35 : 0.5
    const buildRequestBody = (mdl: string) => JSON.stringify({
      model: mdl,
      messages: [
        { role: "system", content: systemPrompt },
        ...openaiMessages,
      ],
      stream: true,
      max_tokens: 4096, // glm-4-flash accepts up to 16K; 4096 keeps answers complete at negligible cost
      temperature, // Lower temperature = faster, more focused
      top_p: 0.9, // Add top_p sampling for better speed/quality balance
    })

    let response: Response
    const zhipuKey = process.env.ZHIPU_API_KEY || process.env.ZHIPU_API_FREE
    const canFallback = apiUrl !== ZHIPU_CHAT_API_URL && !!zhipuKey

    const fallBackToZhipu = async (): Promise<Response> => {
      console.warn('[Chat API] Falling back to Zhipu (glm-4-flash-250414)')
      model = 'glm-4-flash-250414'
      isPremiumModel = false
      return fetch(ZHIPU_CHAT_API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${zhipuKey}`,
        },
        body: buildRequestBody(model),
        signal: timeoutController.signal,
      })
    }

    try {
      response = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`,
        },
        body: buildRequestBody(model),
        signal: timeoutController.signal,
      })
    } catch (fetchError) {
      // Network failure reaching the primary provider (e.g. Gemini endpoint
      // unreachable). Fall back to Zhipu unless it was an abort/timeout.
      if (!canFallback || (fetchError instanceof Error && fetchError.name === 'AbortError')) {
        throw fetchError
      }
      console.warn('[Chat API] Primary provider unreachable:', fetchError)
      response = await fallBackToZhipu()
    }

    // Auth failure from the primary provider (e.g. an invalid/stale
    // GEMINI_API_KEY on Vercel returning 400 "Please pass a valid API key"):
    // retry once with Zhipu and the free model.
    if (!response.ok && [400, 401, 403].includes(response.status) && canFallback) {
      const primaryError = await response.clone().text()
      if (/api\s*key|invalid_argument|unauthenticated|permission/i.test(primaryError)) {
        console.warn('[Chat API] Primary provider auth failed:', response.status, primaryError.substring(0, 200))
        response = await fallBackToZhipu()
      }
    }

    // Clear timeout as we got response
    clearTimeout(timeoutId)

    const apiElapsedTime = Date.now() - apiStartTime
    console.log('[Chat API] AI response received', { status: response.status, model, elapsed: `${apiElapsedTime}ms` })

    if (!response.ok) {
      const errorText = await response.text()
      console.error('[Chat API] AI API error:', response.status, errorText)
      return new Response(
        JSON.stringify({ error: `AI service error (${response.status}): ${errorText.substring(0, 200)}` }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      )
    }

    // Create a TransformStream to convert OpenAI SSE format to plain text.
    // A single TextDecoder with { stream: true } keeps multi-byte UTF-8
    // sequences intact, and a line buffer prevents JSON lines split across
    // network chunks from being silently dropped.
    const sseDecoder = new TextDecoder()
    let sseLineBuffer = ''
    const transformStream = new TransformStream({
      transform(chunk, controller) {
        sseLineBuffer += sseDecoder.decode(chunk, { stream: true })

        // Split by lines; keep the last (possibly partial) line in the buffer
        const lines = sseLineBuffer.split('\n')
        sseLineBuffer = lines.pop() ?? ''

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          const data = line.slice(6)

          // Skip [DONE] message
          if (data.trim() === '[DONE]') continue

          try {
            const parsed = JSON.parse(data)

            // Extract content from OpenAI format
            const content = parsed.choices?.[0]?.delta?.content

            if (content) {
              // Enqueue the text content directly
              controller.enqueue(new TextEncoder().encode(content))
            }
          } catch (e) {
            // Skip invalid JSON
          }
        }
      },
      flush() {
        // Drain the decoder in case a multi-byte sequence is still pending
        sseDecoder.decode()
      },
    })

    const transformedStream = response.body?.pipeThrough(transformStream)

    // Add custom header for fair use notice (client can read from headers)
    const headers: Record<string, string> = {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Transfer-Encoding": "chunked",
    }

    // Include fair use notice in response headers if applicable
    if (fairUseNotice) {
      headers["X-Fair-Use-Notice"] = encodeURIComponent(fairUseNotice)
    }

    if (courseRefs.length > 0) {
      headers["X-Course-Refs"] = encodeURIComponent(JSON.stringify(
        courseRefs.map(r => ({ id: r.id, title: r.title, similarity: Math.round(r.similarity * 100) / 100 }))
      ))
    }

    if (kbRefs.length > 0) {
      headers["X-Kb-Refs"] = encodeURIComponent(JSON.stringify(
        kbRefs.map(r => ({ id: r.id, title: r.title, similarity: Math.round(r.similarity * 100) / 100 }))
      ))
    }

    const totalElapsed = Date.now() - startTime
    console.log('[Chat API] Streaming started', { totalElapsed: `${totalElapsed}ms` })

    // Record assistant message usage (async, don't await)
    recordUsage(userId, 'assistant').catch((err) => {
      console.error('[Chat API] Failed to record assistant usage:', err)
    })

    // Return the streaming response as plain text
    return new Response(transformedStream, {
      headers,
    })
  } catch (error) {
    const totalElapsed = Date.now() - startTime
    console.error('[Chat API] Error after', `${totalElapsed}ms:`, error)

    // Handle AbortError (client cancelled request or timeout)
    if (error instanceof Error && error.name === 'AbortError') {
      return new Response(
        JSON.stringify({ error: getRandomZenError() }),
        { status: 504, headers: { "Content-Type": "application/json" } }
      )
    }

    return new Response(
      JSON.stringify({ error: getRandomZenError() }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }
    )
  }
}
