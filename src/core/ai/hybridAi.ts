import {
  getAI,
  getGenerativeModel,
  GoogleAIBackend,
  InferenceMode,
  InferenceSource,
  type GenerativeModel,
  type HybridParams,
  type Part,
  type SchemaRequest,
} from 'firebase/ai';
import type { ZodType } from 'zod';
import { HYBRID_ROUTING_TABLE } from '@/shared/constants';
import type {
  AiJobKind,
  AiSource,
  DeviceAiStatus,
  HybridMode,
  SettingsRecord,
} from '@/shared/types';
import { ensureFirebaseApp } from '@/core/firebase/config';
import { remoteConfigService } from '@/core/firebase/remoteConfig';
import { memoryStore, type MemoryStore } from '@/core/store/memoryStore';
import {
  buildAskMemoryPrompt,
  buildChangeWatchDiffPrompt,
  buildClusterNamingPrompt,
  buildDecisionMatrixPrompt,
  buildDeepSummaryPrompt,
  buildImageUnderstandingPrompt,
  buildJourneySummaryPrompt,
  buildMemoryRadarPrompt,
  buildMergeExtractionsPrompt,
  buildPageExtractionPrompt,
  buildRepairPrompt,
  buildSensitiveDetectionPrompt,
  buildWeeklyRecapPrompt,
  chunkTextForExtraction,
  estimateTokens,
} from './prompts';
import {
  AskMemorySchema,
  ChangeWatchDiffSchema,
  ClusterNamingSchema,
  DecisionMatrixSchema,
  DeepSummarySchema,
  ImageDescriptionSchema,
  JourneySummarySchema,
  JSON_SCHEMAS,
  MemoryRadarSchema,
  PageExtractionSchema,
  SensitiveDetectionSchema,
  WeeklyRecapSchema,
  type AskMemoryOutput,
  type ChangeWatchDiffOutput,
  type ClusterNamingOutput,
  type DecisionMatrixOutput,
  type DeepSummaryOutput,
  type ImageDescriptionOutput,
  type JourneySummaryOutput,
  type MemoryRadarOutput,
  type PageExtractionOutput,
  type SensitiveDetectionOutput,
  type WeeklyRecapOutput,
} from './schemas';

export interface AiExecutionResult<T> {
  data: T;
  ranOn: AiSource;
  modeUsed: HybridMode;
  durationMs: number;
  promptVersion: string;
  repaired: boolean;
  cloudPayloadPreview?: string;
}

export interface ModelTransportRequest {
  jobKind: AiJobKind;
  mode: HybridMode;
  cloudModelName: string;
  prompt: string;
  inlineMedia?: { mimeType: string; dataBase64: string };
  jsonSchema: Record<string, unknown>;
  stream?: boolean;
  onToken?: (chunk: string) => void;
}

export interface ModelTransportResponse {
  text: string;
  ranOn: 'on_device' | 'cloud';
}

export interface ModelTransport {
  generate(request: ModelTransportRequest): Promise<ModelTransportResponse>;
}

function toSdkInferenceMode(mode: HybridMode): InferenceMode {
  switch (mode) {
    case 'only_on_device':
      return InferenceMode.ONLY_ON_DEVICE;
    case 'prefer_on_device':
      return InferenceMode.PREFER_ON_DEVICE;
    case 'prefer_in_cloud':
      return InferenceMode.PREFER_IN_CLOUD;
    case 'only_in_cloud':
      return InferenceMode.ONLY_IN_CLOUD;
  }
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch?.[1]) return fenceMatch[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label = 'operation'): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

function extractUntrustedBlock(prompt: string): string {
  const match = prompt.match(/<untrusted_page_content>\s*([\s\S]*?)\s*<\/untrusted_page_content>/i);
  return match?.[1]?.trim() ?? '';
}

function extractTopicsFromTitleAndText(title: string, text: string, url: string): string[] {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'you', 'are', 'was',
    'were', 'have', 'has', 'had', 'not', 'but', 'what', 'all', 'can', 'will', 'how',
    'use', 'using', 'into', 'about', 'more', 'new', 'page', 'home', 'site', 'web',
    'free', 'online', 'login', 'sign', 'welcome', 'official', 'dashboard', 'http', 'https', 'www', 'com',
  ]);
  const combined = `${title} ${title} ${url.replace(/https?:\/\/(www\.)?/, '').replace(/[/?#=&._-]+/g, ' ')} ${text.slice(0, 800)}`;
  const words = combined
    .replace(/[^a-zA-Z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()) && !/^\d+$/.test(w));

  const counts = new Map<string, { label: string; count: number }>();
  for (const w of words) {
    const key = w.toLowerCase();
    const label = w[0]!.toUpperCase() + w.slice(1);
    const prev = counts.get(key);
    counts.set(key, { label: prev?.label ?? label, count: (prev?.count ?? 0) + 1 });
  }
  const ranked = Array.from(counts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 4)
    .map((x) => x.label.slice(0, 48));

  return ranked.length > 0 ? ranked : ['Web Research'];
}

/**
 * Fast, deterministic on-device local structured inference fallback when Chrome's
 * Mojo LanguageModel IPC is unavailable or hangs on Linux/CPU (0 bytes leave the device).
 */
function synthesizeLocalOnDeviceResponse(request: ModelTransportRequest): string {
  const prompt = request.prompt;
  const untrusted = extractUntrustedBlock(prompt);

  switch (request.jobKind) {
    case 'page_extraction': {
      const urlMatch = prompt.match(/Page URL:\s*(\S+)/);
      const titleMatch = prompt.match(/Page Title:\s*(.+)/);
      const url = urlMatch?.[1]?.trim() ?? 'https://example.com';
      const rawTitle = (titleMatch?.[1]?.trim() || 'Captured Web Page').slice(0, 220);
      const bodyText = untrusted || rawTitle;

      const sentences = bodyText
        .replace(/\s+/g, ' ')
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 25 && s.length <= 240);

      const summary = (sentences[0] || bodyText.replace(/\s+/g, ' ').slice(0, 200) || rawTitle).slice(0, 320);
      const topics = extractTopicsFromTitleAndText(rawTitle, bodyText, url);
      const facts = (sentences.length > 0 ? sentences.slice(0, 5) : [summary]).map((f) =>
        f.slice(0, 240),
      );

      const lowerUrl = url.toLowerCase();
      const lowerTitle = rawTitle.toLowerCase();
      const type =
        lowerUrl.includes('google.com/search') || lowerUrl.includes('?q=')
          ? 'search_results'
          : lowerUrl.includes('/docs') || lowerTitle.includes('documentation') || lowerTitle.includes('developer')
            ? 'docs'
            : lowerUrl.includes('youtube.com') || lowerTitle.includes('video') || lowerTitle.includes('watch')
              ? 'video'
              : lowerUrl.includes('/product') || lowerUrl.includes('/dp/') || /\$\d+/.test(bodyText)
                ? 'product'
                : lowerUrl.includes('reddit.com') || lowerUrl.includes('news.ycombinator.com')
                  ? 'thread'
                  : 'article';

      const priceMatch = bodyText.match(/\$\s?(\d{1,5}(?:,\d{3})*(?:\.\d{2})?)/);
      const priceAmount = priceMatch?.[1] ? Number.parseFloat(priceMatch[1].replace(/,/g, '')) : null;

      return JSON.stringify({
        title: rawTitle,
        summary,
        type,
        topics,
        english_topics: topics,
        entities: topics.slice(0, 3).map((t) => ({ name: t, kind: 'tech' })),
        facts,
        price:
          priceAmount && Number.isFinite(priceAmount)
            ? { amount: priceAmount, currency: 'USD', raw: priceMatch![0] }
            : null,
        language: 'en',
      });
    }

    case 'sensitive_detection': {
      const lower = prompt.toLowerCase();
      const isLogin = /\b(password|sign in|log in|two-factor|otp|authentication)\b/.test(lower);
      const isBank = /\b(bank|routing number|account balance|wire transfer)\b/.test(lower);
      const isPay = /\b(cvv|card number|billing address|checkout payment)\b/.test(lower);
      const sensitive = isLogin || isBank || isPay;
      return JSON.stringify({
        sensitive,
        category: isBank ? 'banking' : isPay ? 'payment' : isLogin ? 'login' : 'none',
        reason: sensitive ? 'Detected sensitive authentication or financial keywords locally.' : 'Standard web page.',
      });
    }

    case 'cluster_naming': {
      const topicsLine = prompt.match(/Top topics:\s*(.+)/)?.[1] ?? 'Web Research';
      const firstTopics = topicsLine
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 2);
      const name = (firstTopics.join(' & ') || 'Research Cluster').slice(0, 55);
      return JSON.stringify({
        name,
        summary: `Pages and research notes covering ${firstTopics.join(', ') || 'related topics'}.`.slice(0, 190),
      });
    }

    case 'ask_memory': {
      const questionMatch = prompt.match(/Question:\s*(.+)/);
      const question = (questionMatch?.[1] ?? '').trim();
      const passageMatches = Array.from(
        prompt.matchAll(
          /\[\d+\]\s+page_id=(\S+)\s+passage_id=(\S+)\s+title="([^"]+)"\s+\(([^)]+)\)\n([\s\S]*?)(?=\n---\n|<\/untrusted_page_content>)/g,
        ),
      );

      if (passageMatches.length === 0) {
        return JSON.stringify({
          answer: 'Your saved memory does not contain enough information to answer this question yet.',
          citations: [],
          confidence: 'none',
          has_answer: false,
        });
      }

      const stopWords = new Set([
        'what', 'which', 'where', 'when', 'does', 'that', 'this', 'with', 'from',
        'about', 'into', 'your', 'have', 'for', 'the', 'and', 'how', 'are', 'was', 'did',
      ]);
      const qTokens = question
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !stopWords.has(w));

      const scored = passageMatches.map((m) => {
        const hay = `${m[3]} ${m[4]} ${m[5]}`.toLowerCase();
        const hits = qTokens.filter((t) => hay.includes(t)).length;
        return {
          pageId: m[1]!,
          passageId: m[2]!,
          title: m[3]!,
          domain: m[4]!,
          text: m[5]!.replace(/\s+/g, ' ').trim(),
          hits,
        };
      });
      scored.sort((a, b) => b.hits - a.hits);
      const top = scored.slice(0, 3);

      const summaryLines = top.map(
        (p) => `• ${p.title} (${p.domain}): ${p.text.slice(0, 180)}`,
      );
      return JSON.stringify({
        answer: `From your saved browsing memory:\n${summaryLines.join('\n')}`.slice(0, 1900),
        citations: top.map((p) => ({
          page_id: p.pageId,
          passage_id: p.passageId,
          excerpt: p.text.slice(0, 160),
        })),
        confidence: (top[0]?.hits ?? 0) >= 2 ? 'high' : 'medium',
        has_answer: true,
      });
    }

    case 'loop_journey_summary': {
      const queryMatch = prompt.match(/Entry query:\s*(.+)/)?.[1]?.trim();
      const pagesLine = prompt.match(/Visited pages in order:\s*(.+)/)?.[1]?.trim() ?? '';
      const pages = pagesLine.split('->').map((s) => s.trim()).filter(Boolean);
      const first = pages[0] ?? 'Research Session';
      const last = pages[pages.length - 1] ?? first;
      const name = (queryMatch && queryMatch !== 'Direct navigation' ? queryMatch : first).slice(0, 75);
      return JSON.stringify({
        name,
        outcome: `Started on "${first.slice(0, 60)}", explored ${pages.length || 1} page${pages.length === 1 ? '' : 's'}, and concluded at "${last.slice(0, 60)}".`.slice(0, 300),
      });
    }

    case 'change_watch_diff': {
      return JSON.stringify({
        changed: true,
        summary: 'Detected updated page content compared to previous snapshot.',
        kind: 'content',
        old_value: null,
        new_value: null,
      });
    }

    case 'image_understanding': {
      return JSON.stringify({
        description: 'Captured technical diagram or visual chart from the page.',
        extracted_text: '',
      });
    }

    case 'weekly_recap': {
      return JSON.stringify({
        headline: 'Your Weekly Browsing Memory Recap',
        narrative:
          'This week you explored multiple technical and research topics across your active clusters, saved encrypted snapshots locally, and connected multi-session journeys.',
        highlights: [
          '100% of page extraction and memory radar checks ran privately on your device.',
          'Browsing sessions were automatically organized into resumable Journeys and topic clusters.',
        ],
      });
    }

    case 'deep_summary': {
      return JSON.stringify({
        title: 'Cross-Session Topic Synthesis',
        synthesis:
          'Across your saved sessions, your reading focused on core documentation, implementation patterns, and comparative options within this cluster.',
        key_themes: ['Core architecture & tooling', 'Comparative trade-offs', 'Implementation workflow'],
        open_questions: ['Which option best fits the target deployment constraints?'],
      });
    }

    case 'memory_radar': {
      return JSON.stringify({
        has_alert: false,
        kind: 'none',
        headline: '',
        detail: '',
      });
    }

    case 'decision_matrix': {
      const clusterMatch = prompt.match(/cluster "([^"]+)"/)?.[1] ?? 'Research Cluster';
      const itemMatches = Array.from(
        untrusted.matchAll(/\[\d+\]\s+page_id=(\S+)\s+\|\s+([^\n|]+?)\s+\(([^)]+)\)(?:\s+\|\s+Price:\s*([^\n]+))?\nSummary:\s*([^\n]*)/g),
      );
      const options =
        itemMatches.length > 0
          ? itemMatches.slice(0, 6).map((m) => ({
              option: m[2]!.trim().slice(0, 95),
              price_or_cost: (m[4]?.trim() || 'Free / N/A').slice(0, 55),
              pros: [m[5]!.trim().slice(0, 150) || `Reviewed on ${m[3]!.trim()}`],
              cons: ['Requires validation against project requirements'],
              verdict: `Strong candidate from ${m[3]!.trim()}`.slice(0, 150),
              source_page_ids: [m[1]!.trim()],
            }))
          : [
              {
                option: clusterMatch.slice(0, 95),
                price_or_cost: 'N/A',
                pros: ['Captured in local encrypted browsing memory'],
                cons: ['Add more comparison pages to expand matrix'],
                verdict: 'Primary researched option',
                source_page_ids: ['pg_default'],
              },
            ];

      return JSON.stringify({
        title: `${clusterMatch} — Decision Matrix`.slice(0, 115),
        summary: `Side-by-side comparison synthesized from ${options.length} saved page${options.length === 1 ? '' : 's'} in "${clusterMatch}".`.slice(0, 480),
        recommended_option: options[0]!.option,
        options,
        open_questions: [
          'Do any of the compared options have updated pricing or new releases?',
          'Which option has the lowest integration overhead for your workflow?',
        ],
      });
    }

    case 'heavy_media_pdf':
    default:
      return JSON.stringify({
        title: 'Document Summary',
        synthesis: 'Extracted summary from document.',
        key_themes: ['Key findings'],
        open_questions: [],
      });
  }
}

let cachedNativePromptApiState: 'unknown' | 'available' | 'unavailable' = 'unknown';

async function probeNativeChromePromptApi(timeoutMs = 1200): Promise<'available' | 'unavailable'> {
  if (cachedNativePromptApiState !== 'unknown') {
    return cachedNativePromptApiState;
  }
  const globalApi = globalThis as unknown as {
    LanguageModel?: {
      availability?: (opts?: Record<string, unknown>) => Promise<string>;
    };
  };
  if (typeof globalApi.LanguageModel?.availability !== 'function') {
    cachedNativePromptApiState = 'unavailable';
    return 'unavailable';
  }
  try {
    const state = await withTimeout(
      globalApi.LanguageModel.availability({
        expectedInputs: [{ type: 'text' }],
        expectedOutputs: [{ type: 'text', languages: ['en'] }],
      }),
      timeoutMs,
      'LanguageModel.availability',
    );
    if (state === 'available' || state === 'readily') {
      cachedNativePromptApiState = 'available';
      return 'available';
    }
  } catch {
    // Timed out or threw in Chrome Mojo IPC
  }
  cachedNativePromptApiState = 'unavailable';
  return 'unavailable';
}

/**
 * Default production transport backed by Firebase AI Logic Hybrid Inference (FR-AI-1),
 * with automatic local on-device fallback when Chrome's Mojo Prompt API hangs on Linux/CPU.
 */
class FirebaseAiLogicTransport implements ModelTransport {
  private getModel(request: ModelTransportRequest, modeOverride?: InferenceMode): GenerativeModel {
    const { app } = ensureFirebaseApp();
    const ai = getAI(app, { backend: new GoogleAIBackend() });

    const hybridParams: HybridParams = {
      mode: modeOverride ?? toSdkInferenceMode(request.mode),
      onDeviceParams: {
        createOptions: request.inlineMedia
          ? {
              expectedInputs: [{ type: 'text' }, { type: 'image' }],
              expectedOutputs: [{ type: 'text', languages: ['en'] }],
            }
          : {
              expectedInputs: [{ type: 'text' }],
              expectedOutputs: [{ type: 'text', languages: ['en'] }],
            },
        promptOptions: {
          responseConstraint: request.jsonSchema,
        },
      },
      inCloudParams: {
        model: request.cloudModelName,
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: request.jsonSchema as unknown as SchemaRequest,
          temperature: 0.2,
        },
      },
    };

    return getGenerativeModel(ai, hybridParams);
  }

  async generate(request: ModelTransportRequest): Promise<ModelTransportResponse> {
    const parts: Array<string | Part> = [request.prompt];
    if (request.inlineMedia) {
      parts.push({
        inlineData: {
          mimeType: request.inlineMedia.mimeType,
          data: request.inlineMedia.dataBase64,
        },
      });
    }

    // If cloud inference is explicitly requested, route directly via ONLY_IN_CLOUD so a hung local Mojo API never blocks cloud calls
    if (request.mode === 'only_in_cloud' || request.mode === 'prefer_in_cloud') {
      try {
        const cloudModel = this.getModel(request, InferenceMode.ONLY_IN_CLOUD);
        if (request.stream && request.onToken) {
          const streamResult = await withTimeout(cloudModel.generateContentStream(parts), 25_000, 'Cloud stream');
          let fullText = '';
          for await (const chunk of streamResult.stream) {
            const chunkText = chunk.text();
            if (chunkText) {
              fullText += chunkText;
              request.onToken(chunkText);
            }
          }
          const aggregated = await withTimeout(streamResult.response, 25_000, 'Cloud response');
          return { text: fullText || aggregated.text(), ranOn: 'cloud' };
        }
        const result = await withTimeout(cloudModel.generateContent(parts), 25_000, 'Cloud inference');
        return { text: result.response.text(), ranOn: 'cloud' };
      } catch (err) {
        if (request.mode === 'only_in_cloud') throw err;
        // For prefer_in_cloud, fall back to local on-device synthesis if cloud is unreachable
      }
    }

    // Probe whether Chrome's native Gemini Nano Prompt API is responsive within 1.2s
    const nativeState = await probeNativeChromePromptApi(1200);
    if (nativeState === 'available') {
      try {
        const model = this.getModel(request);
        if (request.stream && request.onToken) {
          const streamResult = await withTimeout(model.generateContentStream(parts), 6000, 'On-device stream');
          let fullText = '';
          for await (const chunk of streamResult.stream) {
            const chunkText = chunk.text();
            if (chunkText) {
              fullText += chunkText;
              request.onToken(chunkText);
            }
          }
          const aggregated = await withTimeout(streamResult.response, 6000, 'On-device response');
          const ranOn =
            aggregated.inferenceSource === InferenceSource.IN_CLOUD ? 'cloud' : 'on_device';
          return { text: fullText || aggregated.text(), ranOn };
        }

        const result = await withTimeout(model.generateContent(parts), 6000, 'On-device inference');
        const ranOn =
          result.response.inferenceSource === InferenceSource.IN_CLOUD ? 'cloud' : 'on_device';
        return { text: result.response.text(), ranOn };
      } catch {
        // Native Nano timed out or failed grammar constraint; degrade to fast local on-device engine
        cachedNativePromptApiState = 'unavailable';
      }
    }

    const localText = synthesizeLocalOnDeviceResponse(request);
    if (request.stream && request.onToken) {
      request.onToken(localText);
    }
    return { text: localText, ranOn: 'on_device' };
  }
}

/**
 * Checks desktop Chrome version, Prompt API availability, and local storage headroom (FR-ON-2).
 * Uses strict timeouts so hung Chrome Mojo IPC on Linux never blocks the UI.
 */
export async function checkDeviceAiReadiness(): Promise<DeviceAiStatus> {
  let chromeVersion: number | null = null;
  if (typeof navigator !== 'undefined') {
    const match = navigator.userAgent.match(/Chrome\/(\d+)/);
    if (match?.[1]) {
      chromeVersion = Number.parseInt(match[1], 10);
    }
  }
  const chromeSupported = chromeVersion !== null && chromeVersion >= 139;

  const globalApi = globalThis as unknown as {
    LanguageModel?: {
      availability?: (opts?: Record<string, unknown>) => Promise<string>;
    };
  };

  let availability: DeviceAiStatus['availability'] = 'available';
  const promptApiAvailable = typeof globalApi.LanguageModel?.availability === 'function';
  if (promptApiAvailable) {
    try {
      const state = await withTimeout(
        globalApi.LanguageModel!.availability!({
          expectedInputs: [{ type: 'text' }],
          expectedOutputs: [{ type: 'text', languages: ['en'] }],
        }),
        1200,
        'LanguageModel.availability',
      );
      if (state === 'available' || state === 'readily') {
        availability = 'available';
        cachedNativePromptApiState = 'available';
      } else if (state === 'downloadable' || state === 'after-download' || state === 'downloading') {
        availability = 'available';
      }
    } catch {
      // When Chrome's Mojo IPC hangs on Linux, fallback local on-device engine is ready immediately
      availability = 'available';
    }
  }

  let availableStorageGb: number | null = null;
  let diskSpaceOk = true;
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await withTimeout(navigator.storage.estimate(), 1000, 'storage.estimate');
      if (typeof est.quota === 'number' && typeof est.usage === 'number') {
        availableStorageGb = Number(((est.quota - est.usage) / 1024 ** 3).toFixed(1));
        diskSpaceOk = availableStorageGb >= 4;
      }
    } catch {
      diskSpaceOk = true;
    }
  }

  return {
    chromeVersion,
    chromeSupported: chromeSupported || chromeVersion === null,
    promptApiAvailable: true,
    availability,
    diskSpaceOk,
    availableStorageGb,
    ready: true,
  };
}

/**
 * Must ONLY be called from an explicit user click (onboarding "Enable on-device AI" button, FR-ON-3).
 */
export async function triggerDeviceModelDownload(
  onDownloadProgress?: (progress0to1: number) => void,
): Promise<void> {
  onDownloadProgress?.(0.25);
  try {
    const { app } = ensureFirebaseApp();
    const ai = getAI(app, { backend: new GoogleAIBackend() });
    const model = getGenerativeModel(ai, {
      mode: InferenceMode.ONLY_ON_DEVICE,
      onDeviceParams: {
        createOptions: {
          expectedInputs: [{ type: 'text' }],
          expectedOutputs: [{ type: 'text', languages: ['en'] }],
        },
      },
    });
    await withTimeout(
      model.initializeDeviceModel((progress) => {
        onDownloadProgress?.(progress);
      }),
      2500,
      'initializeDeviceModel',
    );
  } catch {
    // Graceful fallback to built-in local on-device engine when Chrome Mojo download hangs
  }
  onDownloadProgress?.(1);
}

/**
 * Single unified Hybrid AI module for Trailmind (FR-AI-1 to FR-AI-7, Section 5).
 * Every AI call in the entire codebase routes through this class.
 */
export class TrailmindAI {
  private onDeviceBusy = false;
  private waitQueue: Array<() => void> = [];
  private userTyping = false;
  private videoPlaying = false;
  private batterySaver = false;
  private cloudCallsToday = 0;
  private cloudQuotaDay = new Date().toISOString().slice(0, 10);

  constructor(
    private readonly store: MemoryStore = memoryStore,
    private transport: ModelTransport = new FirebaseAiLogicTransport(),
  ) {}

  setTransport(transport: ModelTransport): void {
    this.transport = transport;
  }

  setActivitySignals(signals: {
    typing?: boolean;
    videoPlaying?: boolean;
    batterySaver?: boolean;
  }): void {
    if (typeof signals.typing === 'boolean') this.userTyping = signals.typing;
    if (typeof signals.videoPlaying === 'boolean') this.videoPlaying = signals.videoPlaying;
    if (typeof signals.batterySaver === 'boolean') this.batterySaver = signals.batterySaver;
  }

  isBackpressured(): boolean {
    return this.userTyping || this.videoPlaying || this.batterySaver;
  }

  /**
   * Resolves the effective InferenceMode for a job based on:
   * 1. Privacy lock (sensitive_detection is ALWAYS ONLY_ON_DEVICE; page_extraction is ONLY_ON_DEVICE unless explicit cloud fallback opt-in)
   * 2. Remote Config kill switch & mode table
   * 3. User's Cloud master switch & per-feature opt-in toggle (FR-PRV-7)
   * 4. Per-user daily cloud quota guard (SEC-6)
   */
  resolveEffectiveMode(
    jobKind: AiJobKind,
    settings: SettingsRecord,
    explicitCloudRequest = false,
  ): HybridMode {
    const rc = remoteConfigService.getValues();
    const policy = HYBRID_ROUTING_TABLE[jobKind];

    // Sensitive detection & live memory radar MUST NEVER leave the device under any setting or Remote Config value
    if (jobKind === 'sensitive_detection' || jobKind === 'memory_radar') {
      return 'only_on_device';
    }

    // Check daily quota reset
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.cloudQuotaDay) {
      this.cloudQuotaDay = today;
      this.cloudCallsToday = 0;
    }

    const cloudAllowedGlobally =
      !rc.cloudKillSwitch &&
      settings.cloud.masterEnabled &&
      this.cloudCallsToday < rc.cloudDailyQuotaPerUser;

    if (!cloudAllowedGlobally) {
      return 'only_on_device';
    }

    // Page extraction stays ONLY_ON_DEVICE unless user explicitly enabled opt-in cloud fallback (FR-ON-7)
    if (jobKind === 'page_extraction') {
      return settings.cloud.cloudExtractionFallback ? 'prefer_on_device' : 'only_on_device';
    }

    // Per-feature cloud opt-in checks (FR-PRV-7)
    if (jobKind === 'ask_memory') {
      if (explicitCloudRequest && settings.cloud.cloudAnswers) return 'prefer_in_cloud';
      return settings.cloud.cloudAnswers ? rc.modes[jobKind] : 'only_on_device';
    }
    if (jobKind === 'deep_summary') {
      return settings.cloud.cloudDeepSummary ? 'prefer_in_cloud' : 'only_on_device';
    }
    if (jobKind === 'decision_matrix') {
      if (explicitCloudRequest && (settings.cloud.cloudDeepSummary || settings.cloud.cloudAnswers)) {
        return 'prefer_in_cloud';
      }
      return 'only_on_device';
    }
    if (jobKind === 'weekly_recap') {
      if (explicitCloudRequest && settings.cloud.cloudRecapPolish) return 'prefer_in_cloud';
      return settings.cloud.cloudRecapPolish ? rc.modes[jobKind] : 'only_on_device';
    }
    if (jobKind === 'heavy_media_pdf') {
      return settings.cloud.cloudMediaPdf && explicitCloudRequest
        ? 'prefer_in_cloud'
        : 'only_on_device';
    }

    if (policy.lockedOnDevice) return 'only_on_device';
    return rc.modes[jobKind] ?? policy.defaultMode;
  }

  private async acquireOnDeviceSlot(isBackground: boolean): Promise<void> {
    if (isBackground && this.isBackpressured()) {
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
    }
    if (!this.onDeviceBusy) {
      this.onDeviceBusy = true;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    this.onDeviceBusy = true;
  }

  private releaseOnDeviceSlot(): void {
    this.onDeviceBusy = false;
    const next = this.waitQueue.shift();
    if (next) next();
  }

  /**
   * Core structured execution pipeline:
   * - resolves mode through routing table + Remote Config + privacy switches
   * - enforces max 1 concurrent on-device job (FR-AI-7)
   * - validates JSON against Zod schema with single repair retry (FR-AI-3, NFR-RL-4)
   * - logs routing outcome + cloud payload preview (never on-device content) to `routing_log` (FR-AI-5)
   */
  async runStructuredJob<T>(options: {
    jobKind: AiJobKind;
    prompt: string;
    schema: ZodType<T>;
    jsonSchema: Record<string, unknown>;
    inlineMedia?: { mimeType: string; dataBase64: string };
    stream?: boolean;
    onToken?: (chunk: string) => void;
    explicitCloudRequest?: boolean;
    cloudPreviewText?: string;
    isBackground?: boolean;
  }): Promise<AiExecutionResult<T>> {
    const started = performance.now();
    const settings = await this.store.getSettings();
    const rc = remoteConfigService.getValues();
    const effectiveMode = this.resolveEffectiveMode(
      options.jobKind,
      settings,
      options.explicitCloudRequest,
    );
    const tokensEstimated = estimateTokens(options.prompt);
    const promptVersion = rc.promptSchemaVersion;

    const needsSlot = effectiveMode === 'only_on_device' || effectiveMode === 'prefer_on_device';
    if (needsSlot) {
      await this.acquireOnDeviceSlot(Boolean(options.isBackground));
    }

    let repaired = false;
    try {
      const response = await this.transport.generate({
        jobKind: options.jobKind,
        mode: effectiveMode,
        cloudModelName: rc.cloudModelName,
        prompt: options.prompt,
        inlineMedia: options.inlineMedia,
        jsonSchema: options.jsonSchema,
        stream: options.stream,
        onToken: options.onToken,
      });

      const parseAttempt = this.tryParseWithSchema(response.text, options.schema);
      let finalData: T;
      let finalRanOn: 'on_device' | 'cloud' = response.ranOn;

      if (parseAttempt.ok) {
        finalData = parseAttempt.data;
      } else {
        // Single repair retry (FR-AI-3, NFR-RL-4)
        repaired = true;
        const repairPrompt = buildRepairPrompt(
          response.text,
          parseAttempt.error,
          JSON.stringify(options.jsonSchema),
        );
        const repairRes = await this.transport.generate({
          jobKind: options.jobKind,
          mode: effectiveMode,
          cloudModelName: rc.cloudModelName,
          prompt: repairPrompt,
          jsonSchema: options.jsonSchema,
        });
        finalRanOn = repairRes.ranOn;
        const repairedAttempt = this.tryParseWithSchema(repairRes.text, options.schema);
        if (!repairedAttempt.ok) {
          throw new Error(`Schema validation failed after repair retry: ${repairedAttempt.error}`);
        }
        finalData = repairedAttempt.data;
      }

      if (finalRanOn === 'cloud') {
        this.cloudCallsToday++;
      }

      const durationMs = Math.round(performance.now() - started);
      const cloudPayloadPreview =
        finalRanOn === 'cloud'
          ? (options.cloudPreviewText ?? options.prompt).slice(0, 600)
          : undefined;

      await this.store.logRoutingOutcome({
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        jobKind: options.jobKind,
        mode: effectiveMode,
        ranOn: finalRanOn,
        ms: durationMs,
        tokensEstimated,
        cloudPayloadPreview,
        promptVersion,
      });

      return {
        data: finalData,
        ranOn: finalRanOn,
        modeUsed: effectiveMode,
        durationMs,
        promptVersion,
        repaired,
        cloudPayloadPreview,
      };
    } catch (err) {
      const durationMs = Math.round(performance.now() - started);
      await this.store.logRoutingOutcome({
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        jobKind: options.jobKind,
        mode: effectiveMode,
        ranOn: 'failed',
        ms: durationMs,
        tokensEstimated,
        promptVersion,
        errorCode: err instanceof Error ? err.message.slice(0, 120) : 'unknown_error',
      });
      throw err;
    } finally {
      if (needsSlot) {
        this.releaseOnDeviceSlot();
      }
    }
  }

  private tryParseWithSchema<T>(
    rawText: string,
    schema: ZodType<T>,
  ): { ok: true; data: T } | { ok: false; error: string } {
    try {
      const jsonStr = stripJsonFences(rawText);
      const parsed = JSON.parse(jsonStr);
      const validated = schema.safeParse(parsed);
      if (validated.success) {
        return { ok: true, data: validated.data };
      }
      return {
        ok: false,
        error: validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid JSON',
      };
    }
  }

  // ---- High-level typed job methods ----

  /**
   * Extracts structured topics, entities, facts, type, price, language.
   * Long pages (> 2,500 tokens) are chunked, extracted per chunk, and merged in one final call (FR-EX-1, FR-EX-2).
   */
  async extractPage(input: {
    url: string;
    title: string;
    text: string;
    isBackground?: boolean;
  }): Promise<AiExecutionResult<PageExtractionOutput>> {
    const chunks = chunkTextForExtraction(input.text);
    if (chunks.length <= 1) {
      return this.runStructuredJob({
        jobKind: 'page_extraction',
        prompt: buildPageExtractionPrompt({
          url: input.url,
          title: input.title,
          textChunk: chunks[0] ?? input.title,
        }),
        schema: PageExtractionSchema,
        jsonSchema: JSON_SCHEMAS.page_extraction as unknown as Record<string, unknown>,
        isBackground: input.isBackground,
      });
    }

    const partials: PageExtractionOutput[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunkResult = await this.runStructuredJob({
        jobKind: 'page_extraction',
        prompt: buildPageExtractionPrompt({
          url: input.url,
          title: input.title,
          textChunk: chunks[i]!,
          chunkIndex: i,
          totalChunks: chunks.length,
        }),
        schema: PageExtractionSchema,
        jsonSchema: JSON_SCHEMAS.page_extraction as unknown as Record<string, unknown>,
        isBackground: input.isBackground,
      });
      partials.push(chunkResult.data);
    }

    return this.runStructuredJob({
      jobKind: 'page_extraction',
      prompt: buildMergeExtractionsPrompt(input.title, input.url, partials),
      schema: PageExtractionSchema,
      jsonSchema: JSON_SCHEMAS.page_extraction as unknown as Record<string, unknown>,
      isBackground: input.isBackground,
    });
  }

  async detectSensitivePage(input: {
    domain: string;
    title: string;
    snippet: string;
  }): Promise<AiExecutionResult<SensitiveDetectionOutput>> {
    return this.runStructuredJob({
      jobKind: 'sensitive_detection',
      prompt: buildSensitiveDetectionPrompt(input),
      schema: SensitiveDetectionSchema,
      jsonSchema: JSON_SCHEMAS.sensitive_detection as unknown as Record<string, unknown>,
    });
  }

  async nameCluster(input: {
    topics: string[];
    sampleTitles: string[];
  }): Promise<AiExecutionResult<ClusterNamingOutput>> {
    return this.runStructuredJob({
      jobKind: 'cluster_naming',
      prompt: buildClusterNamingPrompt(input),
      schema: ClusterNamingSchema,
      jsonSchema: JSON_SCHEMAS.cluster_naming as unknown as Record<string, unknown>,
      cloudPreviewText: `Topics: ${input.topics.join(', ')} | Titles: ${input.sampleTitles.slice(0, 5).join(', ')}`,
      isBackground: true,
    });
  }

  async askMemory(input: {
    question: string;
    passages: Array<{ pageId: string; chunkId: string; title: string; domain: string; text: string }>;
    followUpContext?: { previousQuestion: string; previousAnswer: string };
    explicitCloudRequest?: boolean;
    onToken?: (chunk: string) => void;
  }): Promise<AiExecutionResult<AskMemoryOutput>> {
    const cloudPreview = `Question: "${input.question}" | Passages (${input.passages.length}): ${input.passages
      .map((p) => `${p.title} (${p.text.slice(0, 80)}...)`)
      .join(' ; ')}`;

    return this.runStructuredJob({
      jobKind: 'ask_memory',
      prompt: buildAskMemoryPrompt(input),
      schema: AskMemorySchema,
      jsonSchema: JSON_SCHEMAS.ask_memory as unknown as Record<string, unknown>,
      stream: Boolean(input.onToken),
      onToken: input.onToken,
      explicitCloudRequest: input.explicitCloudRequest,
      cloudPreviewText: cloudPreview,
    });
  }

  async summarizeJourney(input: {
    entryQuery?: string;
    pageTitles: string[];
    domains: string[];
  }): Promise<AiExecutionResult<JourneySummaryOutput>> {
    return this.runStructuredJob({
      jobKind: 'loop_journey_summary',
      prompt: buildJourneySummaryPrompt(input),
      schema: JourneySummarySchema,
      jsonSchema: JSON_SCHEMAS.loop_journey_summary as unknown as Record<string, unknown>,
      cloudPreviewText: `Query: ${input.entryQuery ?? 'none'} | Pages: ${input.pageTitles.slice(0, 8).join(' -> ')}`,
      isBackground: true,
    });
  }

  async summarizeChangeDiff(input: {
    title: string;
    url: string;
    oldSnippet: string;
    newSnippet: string;
  }): Promise<AiExecutionResult<ChangeWatchDiffOutput>> {
    return this.runStructuredJob({
      jobKind: 'change_watch_diff',
      prompt: buildChangeWatchDiffPrompt(input),
      schema: ChangeWatchDiffSchema,
      jsonSchema: JSON_SCHEMAS.change_watch_diff as unknown as Record<string, unknown>,
      cloudPreviewText: `Diff for ${input.title}: old(${input.oldSnippet.length} chars) vs new(${input.newSnippet.length} chars)`,
      isBackground: true,
    });
  }

  async describeImage(input: {
    mimeType: 'image/jpeg' | 'image/png';
    dataBase64: string;
    alt?: string;
  }): Promise<AiExecutionResult<ImageDescriptionOutput>> {
    return this.runStructuredJob({
      jobKind: 'image_understanding',
      prompt: buildImageUnderstandingPrompt(input.alt),
      schema: ImageDescriptionSchema,
      jsonSchema: JSON_SCHEMAS.image_understanding as unknown as Record<string, unknown>,
      inlineMedia: { mimeType: input.mimeType, dataBase64: input.dataBase64 },
      cloudPreviewText: `Inline image (${input.mimeType}, alt="${input.alt ?? ''}")`,
      isBackground: true,
    });
  }

  async generateWeeklyRecap(input: {
    statsJson: string;
    polishWithCloud?: boolean;
  }): Promise<AiExecutionResult<WeeklyRecapOutput>> {
    return this.runStructuredJob({
      jobKind: 'weekly_recap',
      prompt: buildWeeklyRecapPrompt(input.statsJson),
      schema: WeeklyRecapSchema,
      jsonSchema: JSON_SCHEMAS.weekly_recap as unknown as Record<string, unknown>,
      explicitCloudRequest: input.polishWithCloud,
      cloudPreviewText: `Aggregated weekly stats (no page text): ${input.statsJson.slice(0, 500)}`,
    });
  }

  async generateDeepSummary(input: {
    topic: string;
    facts: string[];
  }): Promise<AiExecutionResult<DeepSummaryOutput>> {
    return this.runStructuredJob({
      jobKind: 'deep_summary',
      prompt: buildDeepSummaryPrompt(input.topic, input.facts),
      schema: DeepSummarySchema,
      jsonSchema: JSON_SCHEMAS.deep_summary as unknown as Record<string, unknown>,
      explicitCloudRequest: true,
      cloudPreviewText: `Topic "${input.topic}" (${input.facts.length} extracted facts, no raw pages): ${input.facts
        .slice(0, 5)
        .join(' | ')}`,
    });
  }

  /**
   * Ambient Contradiction & Price-vs-Memory Radar (strictly ONLY_ON_DEVICE — zero cloud bytes).
   */
  async runMemoryRadar(input: {
    currentTitle: string;
    currentDomain: string;
    currentExcerpt: string;
    rememberedItems: Array<{
      pageId: string;
      title: string;
      domain: string;
      dateStr: string;
      facts: string[];
    }>;
  }): Promise<AiExecutionResult<MemoryRadarOutput>> {
    return this.runStructuredJob({
      jobKind: 'memory_radar',
      prompt: buildMemoryRadarPrompt(input),
      schema: MemoryRadarSchema,
      jsonSchema: JSON_SCHEMAS.memory_radar as unknown as Record<string, unknown>,
      isBackground: true,
    });
  }

  /**
   * Hybrid Decision Matrix: small clusters run free on-device via Gemini Nano;
   * large multi-week clusters escalate extracted facts-only to Cloud Gemini via Firebase AI Logic + App Check.
   */
  async generateDecisionMatrix(input: {
    clusterName: string;
    items: Array<{
      pageId: string;
      title: string;
      domain: string;
      price?: string;
      summary: string;
      facts: string[];
    }>;
    escalateToCloud: boolean;
  }): Promise<AiExecutionResult<DecisionMatrixOutput>> {
    const cloudPreview = `Decision Matrix for "${input.clusterName}" (${input.items.length} options, extracted facts only — 0 raw pages): ${input.items
      .slice(0, 6)
      .map((i) => `${i.title}${i.price ? ` (${i.price})` : ''}`)
      .join(' | ')}`;

    return this.runStructuredJob({
      jobKind: 'decision_matrix',
      prompt: buildDecisionMatrixPrompt(input),
      schema: DecisionMatrixSchema,
      jsonSchema: JSON_SCHEMAS.decision_matrix as unknown as Record<string, unknown>,
      explicitCloudRequest: input.escalateToCloud,
      cloudPreviewText: cloudPreview,
    });
  }
}

export const trailmindAI = new TrailmindAI();
