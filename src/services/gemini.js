'use strict';

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

function getGeminiKey(store) {
  return (store && store.gemini_api_key) || process.env.GEMINI_API_KEY || '';
}

function isGeminiConfigured(store = null) {
  return Boolean(getGeminiKey(store));
}

async function callGeminiJson(apiKey, prompt) {
  const res = await fetch(`${GEMINI_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.7,
        responseMimeType: 'application/json'
      }
    })
  });

  if (!res.ok) {
    throw new Error(`Gemini API error (${res.status}): ${(await res.text()).slice(0, 240)}`);
  }

  const data = await res.json();
  const text = data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts &&
    data.candidates[0].content.parts[0] &&
    data.candidates[0].content.parts[0].text;

  if (!text) throw new Error('Empty Gemini response');
  return JSON.parse(text);
}

/**
 * Generates 3 concise, high-converting lockscreen push variants (<= 115 chars each)
 * tailored to the brand, campaign goal, segment, and discount code.
 */
async function generateCampaignCopy({ store, goal, segment = 'all', discountCode = '', extraContext = '' }) {
  const apiKey = getGeminiKey(store);
  const codeHint = discountCode || store.reward_discount_code || 'VIP10';

  if (apiKey) {
    try {
      const prompt = `You are a retention copywriter for the e-commerce brand "${store.name}" (${store.domain}).
Write 3 distinct Apple/Google Wallet lockscreen push notification variants for this campaign:
- Goal: ${goal}
- Target Segment: ${segment}
- Auto-applied discount code: ${codeHint}
- Loyalty reward: ${store.reward_label} at ${store.reward_threshold_points} pts (${store.points_per_dollar} pts/$1)
- Extra context: ${extraContext || 'Keep it warm, human, and high-converting without sounding spammy.'}

Strict rules:
- Each message MUST be <= 115 characters so it never truncates on an iPhone lockscreen.
- Each title MUST be <= 36 characters.
- Return ONLY valid JSON with shape:
{ "variants": [ { "angle": "Urgency|VIP Perk|Curiosity", "title": "...", "message": "...", "discount_code": "..." } ] }`;

      const parsed = await callGeminiJson(apiKey, prompt);
      if (Array.isArray(parsed.variants) && parsed.variants.length > 0) {
        return { engine: `gemini (${GEMINI_MODEL})`, variants: parsed.variants.slice(0, 3) };
      }
    } catch (err) {
      console.warn('[Gemini Fallback - Campaign]', err.message);
    }
  }

  // Deterministic high-converting fallback when GEMINI_API_KEY is not configured yet
  const segLabel = segment === 'all' ? 'VIP' : `${segment} VIP`;
  return {
    engine: 'smart-fallback (add GEMINI_API_KEY for live Gemini)',
    variants: [
      {
        angle: 'VIP Perk',
        title: `${store.name} ${segLabel} Access`,
        message: `${goal}: Tap your pass now to auto-apply ${codeHint} at checkout before midnight.`,
        discount_code: codeHint
      },
      {
        angle: 'Points + Reward',
        title: `Unlock ${store.reward_label}`,
        message: `Earn ${store.points_per_dollar} pts/$1 on ${goal.toLowerCase()} today—plus ${codeHint} auto-applied on your pass.`,
        discount_code: codeHint
      },
      {
        angle: 'Direct & Human',
        title: `Quick note from ${store.name}`,
        message: `Saved a spot for our ${segLabel} members on ${goal.toLowerCase()}. Open your pass for ${codeHint}.`,
        discount_code: codeHint
      }
    ]
  };
}

/**
 * Gemini 1-to-1 "AI Picks the Message" engine:
 * Analyzes an individual member's points balance, distance to next tier, recent orders, and active boosts
 * to craft the single highest-converting lockscreen push for that exact customer.
 */
async function pickPersonalizedPush({ store, pass, recentOrders = [], recentPushes = [] }) {
  const apiKey = getGeminiKey(store);
  const nextTier = pass.tier === 'Bronze'
    ? { name: 'Silver', needed: Math.max(0, Number(store.tier_silver_points) - Number(pass.lifetime_points)) }
    : pass.tier === 'Silver'
      ? { name: 'Gold', needed: Math.max(0, Number(store.tier_gold_points) - Number(pass.lifetime_points)) }
      : null;

  const rewardReady = Number(pass.points) >= Number(store.reward_threshold_points);
  const hasBoost = Number(store.active_boost_multiplier || 1) > 1;
  const firstName = (pass.customer_name || 'VIP').split(' ')[0];

  if (apiKey) {
    try {
      const prompt = `You are the Gemini AI retention engine for "${store.name}".
Pick the single highest-converting Apple/Google Wallet lockscreen push notification for this exact VIP member:
- First name: ${firstName}
- Current tier: ${pass.tier}
- Points balance: ${pass.points} pts
- Next tier: ${nextTier ? `${nextTier.needed} pts away from ${nextTier.name}` : 'Already top Gold tier'}
- Reward ready: ${rewardReady ? `YES (${store.reward_label}, code ${store.reward_discount_code})` : `No (${Number(store.reward_threshold_points) - Number(pass.points)} pts away)`}
- Active points boost: ${hasBoost ? `${store.active_boost_multiplier}x (${store.active_boost_label})` : 'None'}
- Orders count: ${recentOrders.length}
- Prior push clicks: ${recentPushes.filter((p) => p.click_count > 0).length} of ${recentPushes.length}

Rules:
- title <= 36 chars, message <= 115 chars.
- Sound personal and human, never robotic.
- Return ONLY JSON: { "title": "...", "message": "...", "discount_code": "...", "reasoning": "1 short sentence" }`;

      const parsed = await callGeminiJson(apiKey, prompt);
      if (parsed && parsed.message) {
        return {
          engine: `gemini (${GEMINI_MODEL})`,
          title: parsed.title || `${store.name} VIP`,
          message: parsed.message,
          discount_code: parsed.discount_code || (rewardReady ? store.reward_discount_code : ''),
          reasoning: parsed.reasoning || 'Tailored by Gemini based on tier and points trajectory.'
        };
      }
    } catch (err) {
      console.warn('[Gemini Fallback - Personalize]', err.message);
    }
  }

  // Deterministic 1-to-1 smart fallback
  if (rewardReady) {
    return {
      engine: 'smart-fallback',
      title: `${firstName}, your reward is ready`,
      message: `You have ${pass.points} pts! Tap your pass to auto-apply ${store.reward_label} (${store.reward_discount_code}).`,
      discount_code: store.reward_discount_code,
      reasoning: 'Member has enough points to redeem their VIP reward right now.'
    };
  }
  if (nextTier && nextTier.needed <= 300) {
    return {
      engine: 'smart-fallback',
      title: `Almost ${nextTier.name} VIP, ${firstName}!`,
      message: `Only ${nextTier.needed} pts from ${nextTier.name} tier${hasBoost ? ` (${store.active_boost_multiplier}x points live now!)` : ''}. Tap to shop.`,
      discount_code: '',
      reasoning: `Member is within 300 points of unlocking ${nextTier.name} tier.`
    };
  }
  return {
    engine: 'smart-fallback',
    title: `${store.name} ${pass.tier} Perk`,
    message: `Hey ${firstName} — share your pass QR for +${store.referral_bonus_points} pts or earn ${store.points_per_dollar * (hasBoost ? store.active_boost_multiplier : 1)} pts/$1 today.`,
    discount_code: '',
    reasoning: 'Promotes points acceleration and pass QR referral loop.'
  };
}

module.exports = {
  isGeminiConfigured,
  generateCampaignCopy,
  pickPersonalizedPush
};
