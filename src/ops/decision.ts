/**
 * ops/decision.ts: opt-in DecisionAdapter interface and reference adapters.
 *
 * A decision adapter is a typed classifier that answers a batch of
 * `noul`, `choice`, and `score` questions about a context passage. The
 * interface is provider-agnostic; the reference factories talk to Gemini
 * Decision 2, TypeSafe Jev, a local OpenAI-compatible or Ollama server,
 * and an offline test mock. Keys are read from the environment only when
 * evaluate() runs, and nothing here is bundled or cached at module load.
 */

// ---------------------------------------------------------------------------
// Types and constants
// ---------------------------------------------------------------------------

export type DecisionQuestionKind = 'noul' | 'choice' | 'score';

export interface DecisionQuestion {
  id: string;
  kind: DecisionQuestionKind;
  prompt: string;
  choices?: readonly string[];
  rubric?: readonly string[];
}

export interface DecisionOutcome {
  id: string;
  choice: string;
  probability: number;
  confidence: number;
  distribution?: Readonly<Record<string, number>>;
}

export interface DecisionMediaInput {
  mimeType: string;
  bytes: Uint8Array;
}

export interface DecisionEvaluateInput {
  contextText?: string;
  contextMedia?: DecisionMediaInput;
  questions: readonly DecisionQuestion[];
}

export interface DecisionAdapter {
  readonly id: string;
  readonly family: string;
  readonly multimodal: boolean;
  evaluate(input: DecisionEvaluateInput): Promise<readonly DecisionOutcome[]>;
}

export type DecisionAdapterErrorCode =
  | 'missing-api-key'
  | 'unsupported-media'
  | 'invalid-question'
  | 'http-error'
  | 'timeout'
  | 'network-error'
  | 'malformed-response';

export class DecisionAdapterError extends Error {
  readonly code: DecisionAdapterErrorCode;
  readonly adapterId: string;
  readonly status?: number;

  constructor(
    adapterId: string,
    code: DecisionAdapterErrorCode,
    message: string,
    options?: { status?: number; cause?: unknown }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DecisionAdapterError';
    this.adapterId = adapterId;
    this.code = code;
    if (options?.status !== undefined) this.status = options.status;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface BaseDecisionAdapterOptions {
  id?: string;
  family?: string;
  endpoint?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  headers?: Readonly<Record<string, string>>;
}

export interface GeminiDecisionAdapterOptions extends BaseDecisionAdapterOptions {}

export interface JevDecisionAdapterOptions extends BaseDecisionAdapterOptions {}

export interface LocalDecisionAdapterOptions extends BaseDecisionAdapterOptions {
  protocol?: 'openai' | 'ollama';
}

export interface MockDecisionAdapterOptions {
  id?: string;
  family?: string;
  multimodal?: boolean;
  handler?: (
    question: DecisionQuestion,
    input: DecisionEvaluateInput,
    index: number
  ) => DecisionOutcome | Omit<DecisionOutcome, 'id'>;
  batchHandler?: (
    input: DecisionEvaluateInput
  ) => readonly DecisionOutcome[] | Promise<readonly DecisionOutcome[]>;
  defaultChoice?: string;
  defaultProbability?: number;
  defaultConfidence?: number;
}

export const DEFAULT_GEMINI_DECISION_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/decisions:evaluate';
export const DEFAULT_GEMINI_DECISION_MODEL = 'gemini-decision-2';
export const DEFAULT_JEV_DECISION_ENDPOINT = 'https://api.typesafe.ai/v1/decisions';
export const DEFAULT_JEV_DECISION_MODEL = 'jev-1.14';
export const DEFAULT_LOCAL_OPENAI_ENDPOINT = 'http://127.0.0.1:8000/v1/decisions';
export const DEFAULT_LOCAL_OLLAMA_ENDPOINT = 'http://127.0.0.1:11434/api/decisions';
export const DEFAULT_LOCAL_DECISION_MODEL = 'nemotron-3.5-decision-8b';
export const DEFAULT_DECISION_TIMEOUT_MS = 30000;

const NOUL_CHOICES: ReadonlySet<string> = new Set(['yes', 'no', 'true', 'false']);

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function clampUnitValue(
  adapterId: string,
  outcomeId: string,
  field: string,
  value: unknown
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < -1e-6 ||
    value > 1 + 1e-6
  ) {
    throw new DecisionAdapterError(
      adapterId,
      'malformed-response',
      `outcome ${outcomeId} field ${field} must be a finite number in [0, 1]`
    );
  }
  return Math.min(1, Math.max(0, value));
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

// ---------------------------------------------------------------------------
// Question and outcome validation
// ---------------------------------------------------------------------------

/**
 * Reject malformed or duplicate questions before they reach any provider.
 * Every failure is an invalid-question DecisionAdapterError naming the
 * adapter that asked.
 */
export function validateDecisionQuestions(
  adapterId: string,
  questions: readonly DecisionQuestion[]
): void {
  if (!Array.isArray(questions)) {
    throw new DecisionAdapterError(adapterId, 'invalid-question', 'questions must be an array');
  }
  if (questions.length === 0) {
    throw new DecisionAdapterError(adapterId, 'invalid-question', 'questions must not be empty');
  }
  const seenIds = new Set<string>();
  for (let index = 0; index < questions.length; index++) {
    const question = questions[index] as unknown;
    const where = `question[${index}]`;
    if (!isPlainRecord(question)) {
      throw new DecisionAdapterError(adapterId, 'invalid-question', `${where} must be an object`);
    }
    const id = question['id'];
    if (!isNonBlankString(id)) {
      throw new DecisionAdapterError(
        adapterId,
        'invalid-question',
        `${where} id must be a non-empty string`
      );
    }
    if (seenIds.has(id)) {
      throw new DecisionAdapterError(
        adapterId,
        'invalid-question',
        `duplicate question id: ${id}`
      );
    }
    seenIds.add(id);
    const prompt = question['prompt'];
    if (!isNonBlankString(prompt)) {
      throw new DecisionAdapterError(
        adapterId,
        'invalid-question',
        `question ${id} prompt must be a non-empty string`
      );
    }
    const kind = question['kind'];
    if (kind !== 'noul' && kind !== 'choice' && kind !== 'score') {
      throw new DecisionAdapterError(
        adapterId,
        'invalid-question',
        `question ${id} has unknown kind: ${String(kind)}`
      );
    }
    if (kind === 'choice') {
      const choices = question['choices'];
      if (!Array.isArray(choices) || choices.length < 2) {
        throw new DecisionAdapterError(
          adapterId,
          'invalid-question',
          `choice question ${id} requires at least two choices`
        );
      }
      const seenChoices = new Set<string>();
      for (const choice of choices) {
        if (!isNonBlankString(choice)) {
          throw new DecisionAdapterError(
            adapterId,
            'invalid-question',
            `choice question ${id} has an empty or non-string choice`
          );
        }
        if (seenChoices.has(choice)) {
          throw new DecisionAdapterError(
            adapterId,
            'invalid-question',
            `choice question ${id} has duplicate choice: ${choice}`
          );
        }
        seenChoices.add(choice);
      }
    }
    if (kind === 'score' && question['rubric'] !== undefined) {
      const rubric = question['rubric'];
      if (!Array.isArray(rubric) || rubric.length === 0) {
        throw new DecisionAdapterError(
          adapterId,
          'invalid-question',
          `score question ${id} rubric must be a non-empty array when provided`
        );
      }
      for (const item of rubric) {
        if (!isNonBlankString(item)) {
          throw new DecisionAdapterError(
            adapterId,
            'invalid-question',
            `score question ${id} rubric entries must be non-empty strings`
          );
        }
      }
    }
  }
}

function extractRawOutcomes(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (isPlainRecord(raw)) {
    for (const field of ['outcomes', 'decisions', 'results']) {
      const value = raw[field];
      if (Array.isArray(value)) return value;
    }
  }
  return null;
}

/**
 * Validate provider outcomes against the requested questions, clamp tiny
 * floating-point drift into [0, 1], and return them sorted in question order.
 */
export function parseAndValidateOutcomes(
  adapterId: string,
  questions: readonly DecisionQuestion[],
  raw: unknown
): DecisionOutcome[] {
  const rawList = extractRawOutcomes(raw);
  if (rawList === null) {
    throw new DecisionAdapterError(
      adapterId,
      'malformed-response',
      'decision response must be an array or an object with an outcomes, decisions, or results array'
    );
  }
  const questionById = new Map<string, DecisionQuestion>();
  for (const question of questions) questionById.set(question.id, question);

  const byId = new Map<string, DecisionOutcome>();
  for (let index = 0; index < rawList.length; index++) {
    const rawOutcome = rawList[index];
    const where = `outcome[${index}]`;
    if (!isPlainRecord(rawOutcome)) {
      throw new DecisionAdapterError(
        adapterId,
        'malformed-response',
        `${where} must be an object`
      );
    }
    const id = rawOutcome['id'];
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new DecisionAdapterError(
        adapterId,
        'malformed-response',
        `${where} id must be a non-empty string`
      );
    }
    const question = questionById.get(id);
    if (!question) {
      throw new DecisionAdapterError(
        adapterId,
        'malformed-response',
        `${where} id does not match a requested question: ${id}`
      );
    }
    if (byId.has(id)) {
      throw new DecisionAdapterError(
        adapterId,
        'malformed-response',
        `duplicate outcome id: ${id}`
      );
    }
    const choice = rawOutcome['choice'];
    if (!isNonBlankString(choice)) {
      throw new DecisionAdapterError(
        adapterId,
        'malformed-response',
        `outcome ${id} choice must be a non-empty string`
      );
    }
    const probability = clampUnitValue(adapterId, id, 'probability', rawOutcome['probability']);
    const confidence = clampUnitValue(adapterId, id, 'confidence', rawOutcome['confidence']);

    if (question.kind === 'choice') {
      const choices = question.choices;
      if (!Array.isArray(choices) || !choices.includes(choice)) {
        throw new DecisionAdapterError(
          adapterId,
          'malformed-response',
          `outcome ${id} choice is not one of the allowed choices: ${choice}`
        );
      }
    } else if (question.kind === 'noul') {
      if (!NOUL_CHOICES.has(choice)) {
        throw new DecisionAdapterError(
          adapterId,
          'malformed-response',
          `outcome ${id} noul choice must be yes, no, true, or false: ${choice}`
        );
      }
    }

    let distribution: Record<string, number> | undefined;
    if (rawOutcome['distribution'] !== undefined) {
      const rawDistribution = rawOutcome['distribution'];
      if (!isPlainRecord(rawDistribution)) {
        throw new DecisionAdapterError(
          adapterId,
          'malformed-response',
          `outcome ${id} distribution must be an object`
        );
      }
      distribution = {};
      for (const [key, value] of Object.entries(rawDistribution)) {
        distribution[key] = clampUnitValue(adapterId, id, `distribution.${key}`, value);
      }
    }

    const outcome: DecisionOutcome = {
      id,
      choice,
      probability,
      confidence,
      ...(distribution !== undefined ? { distribution } : {})
    };
    byId.set(id, outcome);
  }

  const ordered: DecisionOutcome[] = [];
  for (const question of questions) {
    const outcome = byId.get(question.id);
    if (!outcome) {
      throw new DecisionAdapterError(
        adapterId,
        'malformed-response',
        `missing outcome for question: ${question.id}`
      );
    }
    ordered.push(outcome);
  }
  return ordered;
}

// ---------------------------------------------------------------------------
// Shared fetch helper
// ---------------------------------------------------------------------------

interface DecisionRequest {
  url: string;
  headers: Readonly<Record<string, string>>;
  body: unknown;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

async function requestDecisionJson(
  adapterId: string,
  request: DecisionRequest
): Promise<unknown> {
  const fetchFn = request.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timeoutMs = request.timeoutMs;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort: ((reason?: unknown) => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => {
    const error = new Error('decision request aborted');
    error.name = 'AbortError';
    rejectAbort?.(error);
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  const timeoutError = (cause: unknown): DecisionAdapterError =>
    new DecisionAdapterError(
      adapterId,
      'timeout',
      `decision request timed out after ${String(timeoutMs)}ms`,
      { cause }
    );

  try {
    let response: Response;
    try {
      response = await Promise.race([
        fetchFn(request.url, {
          method: 'POST',
          headers: request.headers,
          body: JSON.stringify(request.body),
          signal: controller.signal
        }),
        abortPromise
      ]);
    } catch (error) {
      if (timedOut || isAbortError(error) || controller.signal.aborted) {
        throw timeoutError(error);
      }
      throw new DecisionAdapterError(
        adapterId,
        'network-error',
        `decision request failed: ${errorMessage(error)}`,
        { cause: error }
      );
    }

    const ok =
      typeof response.ok === 'boolean'
        ? response.ok
        : typeof response.status === 'number' && response.status >= 200 && response.status < 300;
    if (!ok) {
      const status = typeof response.status === 'number' ? response.status : undefined;
      throw new DecisionAdapterError(
        adapterId,
        'http-error',
        `decision endpoint returned HTTP ${String(status ?? 'error')}`,
        status !== undefined ? { status } : {}
      );
    }

    const responseLike = response as unknown as {
      text?: () => Promise<string>;
      json?: () => Promise<unknown>;
    };
    if (typeof responseLike.text === 'function') {
      let text: string;
      try {
        text = await Promise.race([responseLike.text(), abortPromise]);
      } catch (error) {
        if (error instanceof DecisionAdapterError) throw error;
        if (timedOut || isAbortError(error) || controller.signal.aborted) {
          throw timeoutError(error);
        }
        throw new DecisionAdapterError(
          adapterId,
          'network-error',
          `decision response body could not be read: ${errorMessage(error)}`,
          { cause: error }
        );
      }
      try {
        return JSON.parse(text) as unknown;
      } catch (error) {
        throw new DecisionAdapterError(
          adapterId,
          'malformed-response',
          `decision response is not valid JSON: ${errorMessage(error)}`,
          { cause: error }
        );
      }
    }
    if (typeof responseLike.json === 'function') {
      try {
        return await Promise.race([responseLike.json(), abortPromise]);
      } catch (error) {
        if (error instanceof DecisionAdapterError) throw error;
        if (timedOut || isAbortError(error) || controller.signal.aborted) {
          throw timeoutError(error);
        }
        throw new DecisionAdapterError(
          adapterId,
          'malformed-response',
          `decision response is not valid JSON: ${errorMessage(error)}`,
          { cause: error }
        );
      }
    }
    throw new DecisionAdapterError(
      adapterId,
      'malformed-response',
      'decision response has no readable body'
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.signal.removeEventListener('abort', onAbort);
  }
}

// ---------------------------------------------------------------------------
// Reference adapters
// ---------------------------------------------------------------------------

export function createGeminiDecisionAdapter(
  opts: GeminiDecisionAdapterOptions = {}
): DecisionAdapter {
  const model = opts.model ?? DEFAULT_GEMINI_DECISION_MODEL;
  const id = opts.id ?? opts.model ?? DEFAULT_GEMINI_DECISION_MODEL;
  const family = opts.family ?? 'gemini';
  const multimodal = true;

  const evaluate = async (input: DecisionEvaluateInput): Promise<readonly DecisionOutcome[]> => {
    validateDecisionQuestions(id, input.questions);
    const apiKey = opts.apiKey ?? process.env.GEMINI_API_KEY;
    if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
      throw new DecisionAdapterError(
        id,
        'missing-api-key',
        'GEMINI_API_KEY is not configured for the Gemini decision adapter'
      );
    }
    const endpoint =
      opts.endpoint ?? process.env.GEMINI_DECISION_ENDPOINT ?? DEFAULT_GEMINI_DECISION_ENDPOINT;
    const payload = {
      model,
      context: {
        ...(input.contextText !== undefined ? { text: input.contextText } : {}),
        ...(input.contextMedia !== undefined
          ? {
              media: {
                mimeType: input.contextMedia.mimeType,
                data: Buffer.from(input.contextMedia.bytes).toString('base64')
              }
            }
          : {})
      },
      questions: input.questions
    };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
      ...(opts.headers ?? {})
    };
    const raw = await requestDecisionJson(id, {
      url: endpoint,
      headers,
      body: payload,
      timeoutMs: opts.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {})
    });
    return parseAndValidateOutcomes(id, input.questions, raw);
  };

  return Object.freeze({ id, family, multimodal, evaluate });
}

export function createJevDecisionAdapter(opts: JevDecisionAdapterOptions = {}): DecisionAdapter {
  const model = opts.model ?? DEFAULT_JEV_DECISION_MODEL;
  const id = opts.id ?? opts.model ?? DEFAULT_JEV_DECISION_MODEL;
  const family = opts.family ?? 'jev';
  const multimodal = false;

  const evaluate = async (input: DecisionEvaluateInput): Promise<readonly DecisionOutcome[]> => {
    validateDecisionQuestions(id, input.questions);
    if (input.contextMedia !== undefined) {
      throw new DecisionAdapterError(
        id,
        'unsupported-media',
        'the Jev decision adapter accepts text context only'
      );
    }
    const apiKey = opts.apiKey ?? process.env.TYPESAFE_API_KEY ?? process.env.JEV_API_KEY;
    if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
      throw new DecisionAdapterError(
        id,
        'missing-api-key',
        'TYPESAFE_API_KEY or JEV_API_KEY is not configured for the Jev decision adapter'
      );
    }
    const endpoint =
      opts.endpoint ?? process.env.JEV_DECISION_ENDPOINT ?? DEFAULT_JEV_DECISION_ENDPOINT;
    const payload = {
      model,
      context: input.contextText ?? '',
      questions: input.questions
    };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(opts.headers ?? {})
    };
    const raw = await requestDecisionJson(id, {
      url: endpoint,
      headers,
      body: payload,
      timeoutMs: opts.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {})
    });
    return parseAndValidateOutcomes(id, input.questions, raw);
  };

  return Object.freeze({ id, family, multimodal, evaluate });
}

function parseJsonContent(adapterId: string, content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw new DecisionAdapterError(
      adapterId,
      'malformed-response',
      `local decision response content is not valid JSON: ${errorMessage(error)}`,
      { cause: error }
    );
  }
}

function extractLocalOutcomesPayload(adapterId: string, raw: unknown): unknown {
  if (isPlainRecord(raw)) {
    if ('outcomes' in raw || 'decisions' in raw || 'results' in raw) return raw;
    const message = raw['message'];
    if (isPlainRecord(message) && typeof message['content'] === 'string') {
      return parseJsonContent(adapterId, message['content']);
    }
    const choices = raw['choices'];
    if (Array.isArray(choices) && choices.length > 0) {
      const first = choices[0];
      if (isPlainRecord(first)) {
        const firstMessage = first['message'];
        if (isPlainRecord(firstMessage) && typeof firstMessage['content'] === 'string') {
          return parseJsonContent(adapterId, firstMessage['content']);
        }
      }
    }
  }
  throw new DecisionAdapterError(
    adapterId,
    'malformed-response',
    'local decision response has no recognized outcomes shape'
  );
}

export function createLocalDecisionAdapter(
  opts: LocalDecisionAdapterOptions = {}
): DecisionAdapter {
  const protocol = opts.protocol ?? 'openai';
  const model = opts.model ?? DEFAULT_LOCAL_DECISION_MODEL;
  const id = opts.id ?? opts.model ?? 'nemotron-3.5-decision-local';
  const family = opts.family ?? 'nemotron';
  const multimodal = false;

  const evaluate = async (input: DecisionEvaluateInput): Promise<readonly DecisionOutcome[]> => {
    validateDecisionQuestions(id, input.questions);
    if (input.contextMedia !== undefined) {
      throw new DecisionAdapterError(
        id,
        'unsupported-media',
        'the local decision adapter accepts text context only'
      );
    }
    const endpoint =
      opts.endpoint ??
      process.env.LOCAL_DECISION_ENDPOINT ??
      (protocol === 'ollama' ? DEFAULT_LOCAL_OLLAMA_ENDPOINT : DEFAULT_LOCAL_OPENAI_ENDPOINT);
    const payload = {
      model,
      context: input.contextText ?? '',
      questions: input.questions,
      ...(protocol === 'ollama' ? { stream: false } : {})
    };
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (typeof opts.apiKey === 'string' && opts.apiKey.trim().length > 0) {
      headers['authorization'] = `Bearer ${opts.apiKey}`;
    }
    if (opts.headers !== undefined) {
      for (const [key, value] of Object.entries(opts.headers)) headers[key] = value;
    }
    const raw = await requestDecisionJson(id, {
      url: endpoint,
      headers,
      body: payload,
      timeoutMs: opts.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {})
    });
    const payloadRaw = extractLocalOutcomesPayload(id, raw);
    return parseAndValidateOutcomes(id, input.questions, payloadRaw);
  };

  return Object.freeze({ id, family, multimodal, evaluate });
}

export function createMockDecisionAdapter(
  opts: MockDecisionAdapterOptions = {}
): DecisionAdapter {
  const id = opts.id ?? 'mock-decision';
  const family = opts.family ?? 'mock';
  const multimodal = opts.multimodal === true;

  const evaluate = async (input: DecisionEvaluateInput): Promise<readonly DecisionOutcome[]> => {
    validateDecisionQuestions(id, input.questions);
    if (input.contextMedia !== undefined && !multimodal) {
      throw new DecisionAdapterError(
        id,
        'unsupported-media',
        'the mock decision adapter is text-only unless multimodal is true'
      );
    }
    if (opts.batchHandler !== undefined) {
      const raw = await opts.batchHandler(input);
      return parseAndValidateOutcomes(id, input.questions, raw);
    }
    const drafts: unknown[] = [];
    for (let index = 0; index < input.questions.length; index++) {
      const question = input.questions[index]!;
      if (opts.handler !== undefined) {
        const produced = await opts.handler(question, input, index);
        if (isPlainRecord(produced)) {
          const draft = produced as unknown as Record<string, unknown>;
          const hasId =
            Object.prototype.hasOwnProperty.call(draft, 'id') && draft['id'] !== undefined;
          drafts.push(hasId ? draft : { ...draft, id: question.id });
        } else {
          drafts.push(produced);
        }
        continue;
      }
      let choice: string;
      if (question.kind === 'choice') {
        choice = opts.defaultChoice ?? question.choices?.[0] ?? 'supported';
      } else if (question.kind === 'noul') {
        choice = 'yes';
      } else {
        choice = question.rubric?.[0] ?? '0';
      }
      drafts.push({
        id: question.id,
        choice,
        probability: opts.defaultProbability ?? 0.5,
        confidence: opts.defaultConfidence ?? 0.5
      });
    }
    return parseAndValidateOutcomes(id, input.questions, drafts);
  };

  return Object.freeze({ id, family, multimodal, evaluate });
}
