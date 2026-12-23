const { buildExercisePrompt } = require('./lib/exercise-prompt');
const { validateBatch, answerLetterToIndex, normalizeText } = require('./lib/exercise-validation');
const { resolveTopic } = require('./lib/grammar-rules');

const questionPool = Object.create(null);
const audioQuestionPool = Object.create(null);
const ttsAudioCache = new Map();

const DEFAULT_MODELS = 'gpt-6-luna';
const AITUNNEL_MODELS = (process.env.AI_MODELS || process.env.AITUNNEL_MODELS || DEFAULT_MODELS)
  .split(',')
  .map((model) => model.trim())
  .filter(Boolean);

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY || process.env.ELEVEN_API_KEY || '';
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';
const ELEVENLABS_MODEL_ID = process.env.ELEVENLABS_MODEL_ID || 'eleven_turbo_v2_5';
const TTS_CACHE_LIMIT = Number(process.env.TTS_CACHE_LIMIT || 180);

// Сколько ждать модель. Без таймаута зависший запрос держал соединение бесконечно.
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 90_000);
// Глубина рассуждения для gpt-5/gpt-6 (reasoning_effort); 'off' — не передавать. Без неё модель
// рассуждает до предела токенов: отвечает дольше таймаута, а вызов оплачивается целиком.
const AI_REASONING_EFFORT = (() => {
  const value = String(process.env.AI_REASONING_EFFORT ?? 'low').trim().toLowerCase();
  return value && value !== 'off' ? value : null;
})();

// Предохранитель: после AI_MAX_FAILURES платных неудач подряд (таймаут, пустой или нечитаемый
// ответ) сервер перестаёт обращаться к модели на AI_PAUSE_MS, каждая следующая пауза вдвое дольше
// (до 6 ч). Игра в это время берёт встроенные вопросы, а запросы клиента ничего не стоят.
// Раньше клиент просил новую партию на каждом вопросе, и каждый неудачный вызов оплачивался.
const AI_MAX_FAILURES = Math.max(1, Number(process.env.AI_MAX_FAILURES || 3));
const AI_PAUSE_MS = Math.max(0, Number(process.env.AI_PAUSE_MS || 10 * 60_000));
const aiGuard = { failures: 0, pauses: 0, pausedUntil: 0 };

function notePaidFailure(reason) {
  aiGuard.failures += 1;
  if (aiGuard.failures < AI_MAX_FAILURES) return;
  aiGuard.failures = 0;
  aiGuard.pauses += 1;
  const pauseMs = Math.min(AI_PAUSE_MS * 2 ** (aiGuard.pauses - 1), 6 * 60 * 60_000);
  aiGuard.pausedUntil = Date.now() + pauseMs;
  console.warn(`[ai] ${AI_MAX_FAILURES} paid failures in a row (last: ${reason}) — AI paused for ${Math.round(pauseMs / 60_000)} min`);
}

function notePaidSuccess() {
  aiGuard.failures = 0;
  aiGuard.pauses = 0;
}

function aiKey() {
  return process.env.AITUNNEL_API_KEY || process.env.OPENAI_API_KEY || '';
}

function aiBaseUrl() {
  if (process.env.AI_BASE_URL) return process.env.AI_BASE_URL.replace(/\/$/, '');
  if (process.env.OPENAI_BASE_URL) return process.env.OPENAI_BASE_URL.replace(/\/$/, '');
  return process.env.AITUNNEL_API_KEY ? 'https://api.aitunnel.ru/v1' : 'https://api.openai.com/v1';
}

function isValidQuestion(question) {
  const optionCount = Array.isArray(question?.options) ? question.options.length : 0;
  return Boolean(
    question &&
    typeof question.text === 'string' &&
    typeof question.display === 'string' &&
    optionCount === 4 &&
    typeof question.correct === 'number' &&
    question.correct >= 0 &&
    question.correct < optionCount
  );
}

function normalizeAnswerText(value) {
  return normalizeText(value);
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Das Textformat aus exercise-prompt.js einlesen.
 *
 * Der Aufgabenteil und der Lösungsschlüssel stehen getrennt. Das ist Absicht:
 * Das Modell muss jede Aufgabe erst lösen und die Lösung danach ausgeschrieben
 * wiederholen — Buchstabe UND Text. Stimmen beide nicht überein, war die Lösung
 * geraten, und die Aufgabe fliegt raus.
 */
// ── Ответ модели: разбор с допуском отклонений от формата ──
// Модели (gpt-6-luna в том числе) пишут задания не всегда «genau so»: с жирным шрифтом и
// заголовками, «Lösungen:» с двоеточием, «1)» вместо «1.», ключом одной строкой. Раньше такой
// ответ — уже оплаченный — целиком уходил в брак.
function normalizeModelText(rawText) {
  return String(rawText || '')
    .replace(/\r/g, '')
    .replace(/^[ \t]*```[^\n]*$/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*[-*•][ \t]+(?=\(?[ABCD][).:]|\d{1,2}[.)]\s)/gim, '')
    .replace(/^[ \t]*Aufgabe[ \t]+(\d{1,2})[ \t]*(?:[:.)][ \t]*|$)/gim, '$1. ')
    .trim();
}

// Начало раздела ответов. Строка «Antworten Sie …» в тексте задания им не считается.
const SOLUTION_MARKER =
  /\n[ \t]*(?:={2,}[ \t]*)?(?:LÖSUNGEN|LOESUNGEN|LÖSUNGSSCHLÜSSEL|LOESUNGSSCHLUESSEL|ANTWORTEN|ANTWORTSCHLÜSSEL|SCHLÜSSEL|SCHLUESSEL|KEYS)\b[ \t]*(?:\([^)\n]*\))?[ \t]*[:=]?[ \t]*(?:={2,})?(?=[ \t]*(?:\n|$|\d))/i;
// «1: A = текст», «1. B) текст», «1 – C».
const KEY_LINE =
  /(?:^|\n)\s*(\d{1,2})\s*[.):=\-–—]\s*\(?([ABCD])\b\)?(?:\s*[=:\-–—]?\s*(.+?))?\s*(?=\n|$)/gi;
// «1-A, 2-C, 3-B» одной строкой.
const KEY_COMPACT = /(\d{1,2})\s*[.):=\-–—]\s*\(?([ABCD])\b/gi;
// Решение в самом задании: «Lösung: C», «Richtige Antwort: B) текст». «Antwort: — Ja» — реплика.
const INLINE_KEY =
  /^(?:Lösung|Loesung|Richtige Antwort|Antwort)\s*:\s*\(?([ABCD])\b\)?(?:\s*[=:\-–—]?\s*(.+))?$/i;

function makeAnswerKey(letter, answer) {
  const index = answerLetterToIndex(letter);
  if (index < 0) return null;
  const answerText = String(answer || '').replace(/^\(?[ABCD]\)\s*/i, '').trim();
  return { index, answerText: /^[,;]/.test(answerText) ? '' : answerText };
}

function readAnswerKeys(keysText) {
  const keyMap = new Map();
  for (const match of keysText.matchAll(KEY_LINE)) {
    const key = makeAnswerKey(match[2], match[3]);
    if (Number(match[1]) > 0 && key) keyMap.set(Number(match[1]), key);
  }
  for (const match of keysText.matchAll(KEY_COMPACT)) {
    const key = makeAnswerKey(match[2], '');
    if (Number(match[1]) > 0 && key && !keyMap.has(Number(match[1]))) keyMap.set(Number(match[1]), key);
  }
  return keyMap;
}

function inlineAnswerKey(lines) {
  for (const line of lines) {
    const match = line.match(INLINE_KEY);
    if (match) return makeAnswerKey(match[1], match[2]);
  }
  return null;
}

// Начало ответа модели одной строкой — для журнала и ответа API.
function answerSnippet(text, max = 1200) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}


function parseTextExercises(rawText, expectedCount) {
  const text = normalizeModelText(rawText);

  const solutionMarker = text.match(
    SOLUTION_MARKER
  );
  // Без раздела ответов задания всё равно разбираются: ответ может стоять в задании.
  const markerAt = solutionMarker ? solutionMarker.index : text.length;

  const tasksText = text
    .slice(0, markerAt)
    .replace(/^\s*(?:={2,}\s*)?AUFGABEN\b[ \t]*:?(?:\s*={2,})?\s*/i, '')
    .trim();
  const keysText = (solutionMarker ? text.slice(markerAt + solutionMarker[0].length) : '').trim();

  const keyMap = readAnswerKeys(keysText);

  const blocks = tasksText
    .split(/\n(?=\s*\d{1,2}[.)]\s+)/)
    .map((block) => block.trim())
    .filter(Boolean);

  const parsed = [];
  for (const block of blocks) {
    const numberMatch = block.match(/^\s*(\d{1,2})[.)]\s*(.*)$/m);
    if (!numberMatch) continue;

    let key = keyMap.get(Number(numberMatch[1])) || null;

    const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
    const optionLines = [];
    const bodyLines = [];
    for (const line of lines) {
      const optionMatch = line.match(/^\(?([ABCD])[).:]\s*(.+)$/i);
      if (optionMatch) {
        optionLines.push({ label: optionMatch[1].toUpperCase(), value: optionMatch[2].trim() });
      } else if (!/^\d{1,2}[.)]\s*$/.test(line)) {
        bodyLines.push(line.replace(/^\d{1,2}[.)]\s*/, '').trim());
      }
    }

    if (!key) key = inlineAnswerKey(bodyLines);
    if (!key) continue;

    if (optionLines.length !== 4) continue;
    const options = ['A', 'B', 'C', 'D'].map(
      (label) => optionLines.find((option) => option.label === label)?.value || ''
    );
    if (options.some((option) => !option)) continue;

    const pick = (pattern) => bodyLines.find((line) => pattern.test(line));
    const formatLine = pick(/^Format\s*:/i);
    const instructionLine = pick(/^Anweisung\s*:/i);
    const displayLine = pick(/^(Aufgabe|Satz|Wörter|Woerter|Dialog)\s*:/i);

    const display = displayLine
      ? displayLine.replace(/^(Aufgabe|Satz|Wörter|Woerter|Dialog)\s*:\s*/i, '').trim()
      : bodyLines.find((line) => !/^(Format|Anweisung)\s*:/i.test(line));

    parsed.push({
      format: formatLine ? formatLine.replace(/^Format\s*:\s*/i, '').trim().toLowerCase() : null,
      text: instructionLine
        ? instructionLine.replace(/^Anweisung\s*:\s*/i, '').trim()
        : 'Выбери правильный вариант.',
      display,
      options,
      correct: key.index,
      correctAnswer: key.answerText || options[key.index] || '',
    });

    if (parsed.length >= expectedCount) break;
  }

  return parsed;
}

function stripOuterQuotes(value) {
  return String(value || '')
    .replace(/^[\s"'`«»„“”]+|[\s"'`«»„“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAudioPairs(rawText, expectedCount) {
  const text = String(rawText || '')
    .replace(/\r/g, '')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```/g, ''))
    .trim();
  const chunks = text
    .split(/\n+|(?=\s*\d{1,2}[\).]\s+)/)
    .map((line) => line.trim())
    .filter(Boolean);

  const parsed = [];
  const seen = new Set();
  for (const chunk of chunks) {
    const line = chunk.replace(/^\s*(?:[-*•]\s*)?(?:\d{1,2}[\).:-]\s*)?/, '').trim();
    if (!line || /^(paare|pairs|sätze|saetze|sentences|antworten|translations)/i.test(line)) continue;

    let match = line.match(/^(?:DE|Deutsch|Original)\s*:\s*(.+?)\s*(?:RU|Russisch|Russian|Русский|Перевод)\s*:\s*(.+)$/i);
    if (!match) match = line.match(/^(.+?)\s*(?:—|–|->|=>|\|)\s*(.+)$/);
    if (!match) match = line.match(/^(.+?)\s+-\s+(.+)$/);
    if (!match) match = line.match(/^(.+?)\s*:\s*(.+)$/);
    if (!match) continue;

    const de = stripOuterQuotes(match[1]);
    const ru = stripOuterQuotes(match[2]);
    if (!de || !ru) continue;
    if (/[А-Яа-яЁё]/.test(de)) continue;
    if (!/[А-Яа-яЁё]/.test(ru)) continue;
    if (de.length < 8 || ru.length < 8 || de.length > 220 || ru.length > 220) continue;

    const key = normalizeAnswerText(de);
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ de, ru });
    if (parsed.length >= expectedCount) break;
  }
  return parsed;
}

function buildRussianDistractors(correct, allPairs) {
  const base = stripOuterQuotes(correct).replace(/\s+/g, ' ');
  const normalizedCorrect = normalizeAnswerText(base);
  const options = [];
  const add = (value) => {
    const option = stripOuterQuotes(value).replace(/\s+/g, ' ');
    if (!option) return;
    const norm = normalizeAnswerText(option);
    if (!norm || norm === normalizedCorrect) return;
    if (options.some((existing) => normalizeAnswerText(existing) === norm)) return;
    options.push(option);
  };

  const swaps = [
    ['может', 'должен'], ['должен', 'может'], ['могу', 'должен'],
    ['покупаю', 'продаю'], ['купить', 'продать'], ['купил', 'продал'],
    ['прибывает', 'отправляется'], ['пришел', 'ушел'], ['пришла', 'ушла'],
    ['оставил', 'положил'], ['оставила', 'положила'], ['стоит', 'лежит'],
    ['лежит', 'стоит'], ['поставил', 'положил'], ['положил', 'поставил'],
    ['знаю', 'умею'], ['умею', 'знаю'], ['получил', 'стал'],
    ['к врачу', 'в аптеку'], ['в аптеку', 'к врачу'], ['на столе', 'в столе'],
    ['в городе', 'за городом'], ['к станции', 'на станции'], ['на станции', 'к станции'],
  ];

  for (const [from, to] of swaps) {
    const re = new RegExp(`(^|[\\s,.;:!?("«])(${from})(?=$|[\\s,.;:!?)"»])`, 'iu');
    if (re.test(base)) add(base.replace(re, `$1${to}`));
  }

  const neighbors = (allPairs || [])
    .map((pair) => pair.ru)
    .filter(Boolean)
    .sort((a, b) => Math.abs(a.length - base.length) - Math.abs(b.length - base.length));
  for (const neighbor of neighbors) add(neighbor);

  return options.slice(0, 3);
}

function formatAudioQuestion(pair, allPairs, level, lexicalTopic) {
  const distractors = buildRussianDistractors(pair.ru, allPairs);
  if (distractors.length < 3) return null;
  const correctAnswer = stripOuterQuotes(pair.ru);
  const options = shuffle([correctAnswer, ...distractors]).slice(0, 4);
  const correct = options.findIndex((option) => normalizeAnswerText(option) === normalizeAnswerText(correctAnswer));
  if (correct < 0) return null;
  if (new Set(options.map(normalizeAnswerText)).size !== 4) return null;

  return {
    mode: 'audio',
    level,
    topic: lexicalTopic || 'Audio',
    text: 'Прослушай немецкое предложение и выбери точный русский перевод.',
    display: 'Немецкая фраза звучит вслух. Выбери перевод на грибе.',
    audioText: pair.de,
    options,
    correct,
  };
}

function normalizeAudioQuestion(raw, level, lexicalTopic) {
  if (!raw || typeof raw !== 'object') return null;
  const audioText = stripOuterQuotes(raw.audioText || raw.audio || raw.de || raw.satz || raw.sentence);
  if (!audioText || /[А-Яа-яЁё]/.test(audioText)) return null;

  const options = Array.isArray(raw.options)
    ? raw.options.map((option) => stripOuterQuotes(option)).filter(Boolean)
    : [];
  if (options.length !== 4 || options.some((option) => !/[А-Яа-яЁё]/.test(option))) return null;

  let correct = typeof raw.correct === 'number' ? raw.correct : Number.NaN;
  if (!Number.isInteger(correct)) correct = answerLetterToIndex(raw.correct);
  if (correct < 0 && raw.correctAnswer) {
    const correctAnswer = normalizeAnswerText(raw.correctAnswer);
    correct = options.findIndex((option) => normalizeAnswerText(option) === correctAnswer);
  }
  if (!Number.isInteger(correct) || correct < 0 || correct > 3) return null;
  if (new Set(options.map(normalizeAnswerText)).size !== 4) return null;

  const question = {
    mode: 'audio',
    level,
    topic: lexicalTopic || 'Audio',
    text: raw.text || 'Прослушай немецкое предложение и выбери точный русский перевод.',
    display: raw.display || 'Немецкая фраза звучит вслух. Выбери перевод на грибе.',
    audioText,
    options,
    correct,
  };
  return isValidQuestion(question) ? question : null;
}

function parseJsonAudioQuestions(rawText, expectedCount, level, lexicalTopic) {
  const text = String(rawText || '').trim();
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  const jsonStr = jsonMatch ? jsonMatch[0] : text;
  const parsed = JSON.parse(jsonStr);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item) => normalizeAudioQuestion(item, level, lexicalTopic))
    .filter(Boolean)
    .slice(0, expectedCount);
}

function buildAudioPrompt({ level, lexicalTopic, questionsCount, exclude }) {
  const excludePart = exclude && exclude.length
    ? `\nDo not reuse these German sentences: ${exclude.slice(-12).map((item) => `"${item}"`).join(', ')}\n`
    : '';

  return `You are an experienced DaF teacher building listening-comprehension tasks with strong, fair distractors.

Create exactly ${questionsCount} short German listening tasks with one exact Russian translation and three wrong Russian options.
Level: ${level}. Do not use grammar or vocabulary above ${level}.
Lexical topic: ${lexicalTopic || 'Alltag'}.
${excludePart}
Rules:
1. Every German sentence is natural, complete, and 6 to 14 words long.
2. The correct Russian option is an exact translation.
3. Wrong options are realistic learner traps: similar word field, separable prefix, modal verb, preposition, case relation, movement direction, false friend, or verb valency.
4. All four options are Russian, similarly short, plausible, and distinct.

Output only a JSON array, no Markdown:
[
  {
    "audioText": "Ich hole das Rezept in der Apotheke ab.",
    "options": [
      "Я забираю рецепт в аптеке.",
      "Я отдаю рецепт в аптеке.",
      "Я забираю чек в аптеке.",
      "Я забираю рецепт у врача."
    ],
    "correct": 0
  }
]

Write exactly ${questionsCount} objects now.`;
}

// Запрос к модели. Следующая модель из списка пробуется, только если эта отказала сразу
// (HTTP-ошибка: модели нет, сервис недоступен) — такой отказ не тарифицируется. Если модель
// приняла запрос, AI Tunnel берёт деньги за всё, что она сгенерировала, даже когда мы не дождались
// ответа. Поэтому на таймауте, обрыве и пустом ответе перебор останавливается: следующая модель
// стоила бы ещё столько же (раньше за один запрос уходило до пяти платных вызовов подряд).
async function requestAiText(prompt, maxTokens, systemPrompt = '') {
  const key = aiKey();
  if (!key) {
    const error = new Error('AITUNNEL_API_KEY is not configured');
    error.statusCode = 503;
    throw error;
  }

  const fail = (statusCode, message) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
  };

  const pausedFor = aiGuard.pausedUntil - Date.now();
  if (pausedFor > 0) {
    throw fail(503, `AI paused after repeated failures, retry in ${Math.ceil(pausedFor / 60_000)} min`);
  }

  const errors = [];
  for (const model of AITUNNEL_MODELS) {
    // Рассуждающие модели не принимают max_tokens и просят max_completion_tokens; старые (gpt-4o)
    // не знают reasoning_effort. На такой отказ (400, бесплатный) та же модель повторяется.
    let tokenField = 'max_tokens';
    let effort = AI_REASONING_EFFORT;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
      let response;
      let bodyText;
      try {
        response = await fetch(`${aiBaseUrl()}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            [tokenField]: maxTokens,
            ...(effort ? { reasoning_effort: effort } : {}),
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: prompt },
            ],
          }),
          signal: controller.signal,
        });
        bodyText = await response.text();
      } catch (error) {
        const reason = error?.name === 'AbortError'
          ? `no answer within ${Math.round(AI_TIMEOUT_MS / 1000)} s`
          : error?.message || String(error);
        console.warn(`[ai] ${model}: ${reason} — stop, the call is already billed`);
        notePaidFailure(`${model}: ${reason}`);
        throw fail(504, `AI generation stopped at ${model}: ${reason}`);
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        if (response.status === 400 && tokenField === 'max_tokens' && /max_completion_tokens/.test(bodyText)) {
          tokenField = 'max_completion_tokens';
          continue;
        }
        if (response.status === 400 && effort && /reasoning/i.test(bodyText)) {
          effort = null;
          continue;
        }
        errors.push(`${model}: HTTP ${response.status} ${bodyText.slice(0, 220)}`);
        break;
      }

      let data;
      try {
        data = JSON.parse(bodyText);
      } catch (_) {
        notePaidFailure(`${model}: answer is not JSON`);
        throw fail(502, `AI generation stopped at ${model}: answer is not JSON`);
      }
      const choice = data.choices?.[0];
      const content = choice?.message?.content;
      if (content && content.trim()) return content.trim();
      notePaidFailure(`${model}: empty response`);
      throw fail(502, `AI generation stopped at ${model}: empty response (finish_reason: ${choice?.finish_reason || '?'})`);
    }
  }

  throw fail(502, `AI generation failed, every model refused: ${errors.join(' | ')}`);
}

function putTtsCache(key, entry) {
  if (ttsAudioCache.has(key)) ttsAudioCache.delete(key);
  ttsAudioCache.set(key, entry);
  while (ttsAudioCache.size > TTS_CACHE_LIMIT) {
    const oldestKey = ttsAudioCache.keys().next().value;
    ttsAudioCache.delete(oldestKey);
  }
}

function installQuizRoutes(app) {
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/quiz/status', (_req, res) => {
    res.json({
      ok: true,
      generationConfigured: Boolean(aiKey()),
      ttsConfigured: Boolean(ELEVENLABS_API_KEY),
      models: AITUNNEL_MODELS,
    });
  });

  app.post('/api/generate-questions', async (req, res) => {
    const { level, lexicalTopic, grammarTopic, isWortstellung, count, exclude } = req.body || {};
    if (!level || !grammarTopic) {
      return res.status(400).json({ error: 'level and grammarTopic are required' });
    }

    const questionsCount = Math.max(1, Math.min(20, Number(count) || 10));
    const cacheKey = `${level}:${grammarTopic}:${lexicalTopic || ''}:${isWortstellung ? 'w' : 'g'}`;
    if (questionPool[cacheKey] && questionPool[cacheKey].length >= questionsCount) {
      return res.json({ questions: questionPool[cacheKey].splice(0, questionsCount) });
    }

    // Etwas mehr anfordern als gebraucht: Substanz- und Dublettenprüfung
    // sortieren regelmäßig einzelne Aufgaben aus.
    const requestCount = Math.min(20, questionsCount + 4);
    const excludeList = Array.isArray(exclude) ? exclude : [];

    const prompt = buildExercisePrompt({
      level,
      lexicalTopic,
      grammarTopic,
      isWortstellung: Boolean(isWortstellung),
      count: requestCount,
      exclude: excludeList,
      output: 'text',
    });

    try {
      const text = await requestAiText(prompt, 8192);
      const parsed = parseTextExercises(text, requestCount);

      const { questions, rejected, formatCounts } = validateBatch(parsed, {
        grammarTopic,
        isWortstellung: Boolean(isWortstellung),
        count: questionsCount,
        exclude: excludeList,
      });

      const label = `${resolveTopic(grammarTopic) || grammarTopic} ${level}`;
      if (rejected.length) {
        console.warn(`[${label}] ${questions.length}/${parsed.length} Aufgaben übernommen; aussortiert: ${rejected.join('; ')}`);
      }
      if (questions.length) {
        console.log(`[${label}] Formate:`, formatCounts);
      }

      if (!questions.length) {
        if (!parsed.length) console.warn(`[${label}] Antwort nicht lesbar: ${answerSnippet(text, 600)}`);
        notePaidFailure('no usable tasks');
        return res.status(502).json({
          error: 'No valid questions in LLM response',
          detail: rejected.slice(0, 5).join('; ') || `Antwort ließ sich nicht parsen: ${answerSnippet(text)}`,
        });
      }

      if (questions.length > questionsCount) {
        if (!questionPool[cacheKey]) questionPool[cacheKey] = [];
        questionPool[cacheKey].push(...questions.slice(questionsCount));
      }

      notePaidSuccess();
      res.json({ questions: questions.slice(0, questionsCount) });
    } catch (error) {
      res.status(error.statusCode || 502).json({ error: error.message || 'Failed to generate questions' });
    }
  });

  app.post('/api/generate-audio-questions', async (req, res) => {
    const { level, lexicalTopic, count, exclude } = req.body || {};
    if (!level) return res.status(400).json({ error: 'level is required' });

    const questionsCount = Math.max(1, Math.min(20, Number(count) || 10));
    const cacheKey = `audio:${level}:${lexicalTopic || ''}`;
    if (audioQuestionPool[cacheKey] && audioQuestionPool[cacheKey].length >= questionsCount) {
      return res.json({ questions: audioQuestionPool[cacheKey].splice(0, questionsCount) });
    }

    const prompt = buildAudioPrompt({
      level,
      lexicalTopic,
      questionsCount: Math.max(questionsCount, 10),
      exclude: Array.isArray(exclude) ? exclude : [],
    });

    try {
      const text = await requestAiText(prompt, 4096);
      let valid = [];
      try {
        valid = parseJsonAudioQuestions(text, Math.max(questionsCount, 10), level, lexicalTopic);
      } catch (_) {
        valid = [];
      }

      if (!valid.length) {
        const pairs = parseAudioPairs(text, Math.max(questionsCount, 10));
        valid = pairs.map((pair) => formatAudioQuestion(pair, pairs, level, lexicalTopic)).filter(isValidQuestion);
      }
      if (!valid.length) {
        notePaidFailure('unreadable audio answer');
        return res.status(502).json({ error: 'No valid audio questions in LLM response', detail: answerSnippet(text) });
      }

      if (valid.length > questionsCount) {
        if (!audioQuestionPool[cacheKey]) audioQuestionPool[cacheKey] = [];
        audioQuestionPool[cacheKey].push(...valid.slice(questionsCount));
      }

      notePaidSuccess();
      res.json({ questions: valid.slice(0, questionsCount) });
    } catch (error) {
      res.status(error.statusCode || 502).json({ error: error.message || 'Failed to generate audio questions' });
    }
  });

  app.post('/api/tts', async (req, res) => {
    const text = String(req.body?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) return res.status(400).json({ error: 'text is required' });
    if (text.length > 420) return res.status(400).json({ error: 'text is too long' });
    if (!ELEVENLABS_API_KEY) {
      return res.status(503).json({ error: 'ELEVENLABS_API_KEY is not configured' });
    }

    const cacheKey = `${ELEVENLABS_VOICE_ID}:${ELEVENLABS_MODEL_ID}:${text}`;
    const cached = ttsAudioCache.get(cacheKey);
    if (cached) {
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('X-TTS-Cache', 'HIT');
      return res.send(cached.buffer);
    }

    try {
      const ttsResponse = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(ELEVENLABS_VOICE_ID)}`, {
        method: 'POST',
        headers: {
          Accept: 'audio/mpeg',
          'Content-Type': 'application/json',
          'xi-api-key': ELEVENLABS_API_KEY,
        },
        body: JSON.stringify({
          text,
          model_id: ELEVENLABS_MODEL_ID,
          voice_settings: {
            stability: 0.45,
            similarity_boost: 0.75,
            use_speaker_boost: true,
          },
        }),
      });

      if (!ttsResponse.ok) {
        const detail = await ttsResponse.text().catch(() => '');
        return res.status(502).json({ error: 'ElevenLabs TTS failed', detail: detail.slice(0, 500) });
      }

      const contentType = ttsResponse.headers.get('content-type') || 'audio/mpeg';
      const buffer = Buffer.from(await ttsResponse.arrayBuffer());
      if (!buffer.length) return res.status(502).json({ error: 'ElevenLabs returned empty audio' });

      putTtsCache(cacheKey, { buffer, contentType });
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('X-TTS-Cache', 'MISS');
      res.send(buffer);
    } catch (error) {
      res.status(502).json({ error: 'ElevenLabs TTS request failed', detail: error?.message || String(error) });
    }
  });
}

module.exports = { installQuizRoutes, parseTextExercises };
