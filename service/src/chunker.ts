import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import type { BotConfig, ChunkPayload, SaveMessage } from './types.ts';
import { EmbeddingError, generateEmbedding } from './embeddings.ts';
import { ensureCollection, upsertPoint } from './qdrant.ts';
import { logActivity } from './activity.ts';
import { SeenIds } from './seen.ts';

/** Mirrors st-qdrant-memory's formatDateForChunk: YYYY-MM-DD from the oldest message. */
function formatDateForChunk(timestamp: number): string {
  const d = new Date(timestamp);
  if (isNaN(d.getTime())) return new Date().toISOString().split('T')[0]!;
  return d.toISOString().split('T')[0]!;
}

interface BufferedMessage {
  speaker: string;
  text: string;
  messageId: string;
  ts: number;
  /** Set when one long message was cut into pieces: this piece's character range in the original text. */
  span?: { start: number; end: number; total: number };
}

interface Buffer {
  messages: BufferedMessage[];
  source: string;
  chars: number;
  channelId?: string;
  guildId?: string;
  timer: ReturnType<typeof setTimeout> | null;
}

interface Job {
  buf: Buffer;
  collection: string;
  cfg: BotConfig;
  /** Set when this job is a piece of an oversized chunk: the id that chunk had. */
  splitFrom?: string;
}

/** Delay before flushing once the buffer passes chunkMinSize (same as the ST extension). */
const MIN_SIZE_FLUSH_MS = 5_000;

/** Retry backoff for chunks that failed to embed or store. */
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;

/**
 * Longest chunk text sent to the embeddings model, in characters.
 * text-embedding-3-large takes at most 8192 tokens. English prose runs about
 * 4 characters a token and dense text (code, URLs, other scripts) nearer 2.5,
 * so 20k characters fits nearly everything; a chunk the provider still calls
 * too long is halved again.
 */
const EMBED_MAX_CHARS = 20_000;
/** A chunk this short that is still "too long" can't be fixed by splitting: quarantine it. */
const MIN_SPLIT_CHARS = 1_000;
/** Other rejections of the input itself (HTTP 400/413/422) get this many attempts before quarantine. */
const BAD_INPUT_MAX_ATTEMPTS = 12;

/** "[YYYY-MM-DD]\nSpeaker: text\n…" (date = oldest message), byte-compatible with st-qdrant-memory. */
function renderChunk(msgs: BufferedMessage[]): string {
  let chunkText = '';
  for (const m of msgs) chunkText += `${m.speaker}: ${m.span ? spanLabel(m.span) : ''}${m.text}\n`;
  return `[${formatDateForChunk(Math.min(...msgs.map(m => m.ts)))}]\n${chunkText}`;
}

function spanLabel(span: { start: number; end: number; total: number }): string {
  const n = (x: number) => x.toLocaleString('en-US');
  return `[long message, characters ${n(span.start + 1)}–${n(span.end)} of ${n(span.total)}] `;
}

/** Cut text into pieces of at most `max` chars, preferring paragraph, line, sentence, then word breaks. */
function cutText(text: string, max: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const floor = Math.floor(max * 0.6);
    let at = -1;
    for (const sep of ['\n\n', '\n', '. ', ' ']) {
      const i = window.lastIndexOf(sep);
      if (i >= floor) { at = i + sep.length; break; }
    }
    if (at < 0) at = max;
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

/**
 * Per-bot save pipeline with st-qdrant-memory chunking semantics:
 * buffer messages; flush immediately at >= chunkMaxSize chars, after 5s
 * at >= chunkMinSize, else after chunkTimeoutMs. One buffer per
 * (bot, source, channel) so chunks never interleave conversations.
 */
export class BotChunker {
  private buffers = new Map<string, Buffer>();
  readonly seen: SeenIds;
  private ensuredCollections = new Set<string>();
  /** Chunks waiting to be embedded and stored, keyed by their point id. */
  private jobs = new Map<string, Job>();
  /** Jobs with an attempt in flight, and failed attempts per job (for backoff). */
  private running = new Set<string>();
  private failures = new Map<string, number>();
  private journalPath: string;
  private quarantinePath: string;

  // Accepted saves survive service restarts and failed embedding requests.
  // The point id is persisted too, so a retry after an uncertain upsert
  // overwrites the same point instead of adding a duplicate.
  private persist(): void {
    const clean = (buf: Buffer) => ({ ...buf, timer: null });
    const state = { buffers: [...this.buffers].map(([key, buf]) => [key, clean(buf)]),
      jobs: [...this.jobs].map(([id, job]) => [id, { ...job, buf: clean(job.buf) }]) };
    try {
      writeFileSync(this.journalPath + '.tmp', JSON.stringify(state));
      renameSync(this.journalPath + '.tmp', this.journalPath);
    } catch (err) {
      // Keep saving in memory; only restart-survival is lost.
      console.error('[chunker] journal write failed:', (err as Error).message);
    }
  }

  constructor(
    private botName: string,
    private getCfg: () => BotConfig,
  ) {
    this.seen = new SeenIds(botName);
    const dir = new URL('../data/', import.meta.url).pathname;
    mkdirSync(dir, { recursive: true });
    this.journalPath = `${dir}pending-${botName.replace(/[^a-z0-9_-]/gi, '_')}.json`;
    this.quarantinePath = `${dir}quarantine-${botName.replace(/[^a-z0-9_-]/gi, '_')}.jsonl`;
    if (existsSync(this.journalPath)) {
      try {
        const state = JSON.parse(readFileSync(this.journalPath, 'utf-8'));
        this.buffers = new Map(state.buffers || []);
        this.jobs = new Map(state.jobs || []);
      } catch (err) {
        console.error('[chunker] unreadable journal, starting empty:', (err as Error).message);
      }
      for (const [key, buf] of this.buffers) this.schedule(key, buf, this.getCfg());
      for (const id of this.jobs.keys()) void this.runJob(id);
    }
  }

  resolveSpeaker(msg: SaveMessage, cfg: BotConfig): string {
    if (msg.speaker_kind === 'self') return cfg.selfSpeaker;
    const userId = msg.user_id ?? msg.discord_user_id;
    if (userId && cfg.speakerAliases[userId]) {
      return cfg.speakerAliases[userId]!;
    }
    return msg.speaker_name || 'Unknown';
  }

  /** Accept messages; returns how many were newly buffered (vs filtered/duplicate). */
  accept(messages: SaveMessage[], source = 'discord'): number {
    const cfg = this.getCfg();
    let buffered = 0;
    for (const msg of messages) {
      const text = (msg.text ?? '').trim();
      if (text.length < cfg.minMessageLength) continue;
      if (this.seen.has(msg.message_id)) continue;

      const key = `${source}:${msg.channel_id ?? 'unknown'}`;
      let buf = this.buffers.get(key);
      if (!buf) {
        buf = { messages: [], source, chars: 0, channelId: msg.channel_id, guildId: msg.guild_id, timer: null };
        this.buffers.set(key, buf);
      }
      buf.messages.push({
        speaker: this.resolveSpeaker(msg, cfg),
        text,
        messageId: msg.message_id,
        ts: msg.ts || Date.now(),
      });
      buf.chars += text.length;
      this.persist();
      this.seen.addAll([msg.message_id]);
      buffered++;
      this.schedule(key, buf, cfg);
    }
    return buffered;
  }

  private schedule(key: string, buf: Buffer, cfg: BotConfig): void {
    if (buf.timer) clearTimeout(buf.timer);
    if (buf.chars >= cfg.chunkMaxSize) {
      buf.timer = null;
      void this.flush(key);
      return;
    }
    const delay = buf.chars >= cfg.chunkMinSize ? MIN_SIZE_FLUSH_MS : cfg.chunkTimeoutMs;
    buf.timer = setTimeout(() => void this.flush(key), delay);
  }

  async flush(key: string): Promise<void> {
    const buf = this.buffers.get(key);
    if (!buf || buf.messages.length === 0) return;
    this.buffers.delete(key);
    if (buf.timer) clearTimeout(buf.timer);
    const cfg = this.getCfg();
    const id = randomUUID();
    this.jobs.set(id, { buf: {...buf, timer: null}, collection: cfg.collection, cfg: {...cfg} });
    this.persist();
    await this.runJob(id);
  }

  private async runJob(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || this.running.has(id)) return;
    this.running.add(id);
    const { buf, cfg } = job;
    const msgs = buf.messages;
    const finalText = renderChunk(msgs);
    const oldestTs = Math.min(...msgs.map(m => m.ts));

    // Too long to embed in one request: store it as several points instead.
    if (finalText.length > EMBED_MAX_CHARS && this.split(id, EMBED_MAX_CHARS)) {
      this.running.delete(id);
      return;
    }

    const payload: ChunkPayload = {
      text: finalText,
      speakers: [...new Set(msgs.map(m => m.speaker))].join(', '),
      messageCount: msgs.length,
      timestamp: oldestTs,
      messageIds: msgs.map(m => m.messageId).join(','),
      isChunk: true,
      source: buf.source,
      ...(buf.channelId ? { channelId: buf.channelId } : {}),
      ...(buf.guildId ? { guildId: buf.guildId } : {}),
      ...(job.splitFrom ? { splitFrom: job.splitFrom } : {}),
    };

    try {
      if (!this.ensuredCollections.has(cfg.collection)) {
        await ensureCollection(cfg.collection, cfg.embeddingDimensions);
        this.ensuredCollections.add(cfg.collection);
      }
      const vector = await generateEmbedding(finalText, cfg.embeddingModel, cfg.embeddingDimensions);
      await upsertPoint(cfg.collection, id, vector, payload as unknown as Record<string, unknown>);
      this.jobs.delete(id);
      this.failures.delete(id);
      this.persist();
      logActivity({
        kind: 'save',
        bot: this.botName,
        detail: `saved chunk: ${msgs.length} msg(s), ${finalText.length} chars${job.splitFrom ? ` (piece of ${job.splitFrom})` : ''} → ${cfg.collection}`,
        data: { speakers: payload.speakers, chars: finalText.length, channelId: buf.channelId },
      });
    } catch (err) {
      const failures = (this.failures.get(id) ?? 0) + 1;
      if (err instanceof EmbeddingError && err.tooLong) {
        // The provider counts tokens, not characters: halve and try again.
        if (finalText.length >= 2 * MIN_SPLIT_CHARS && this.split(id, Math.ceil(finalText.length / 2))) return;
        if (this.quarantine(id, err.message)) return;
      } else if (err instanceof EmbeddingError && err.badInput && failures >= BAD_INPUT_MAX_ATTEMPTS) {
        if (this.quarantine(id, err.message)) return;
      }
      // Back off: 30 s, doubling, at most 15 min between attempts.
      // Re-check the collection on the next attempt (it may have been deleted).
      this.ensuredCollections.delete(cfg.collection);
      this.failures.set(id, failures);
      const delayMs = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
      logActivity({
        kind: 'error',
        bot: this.botName,
        detail: `save flush failed (attempt ${failures}, retrying in ${Math.round(delayMs / 1000)}s): ${(err as Error).message}`,
        data: { messageCount: msgs.length, chars: finalText.length },
      });
      setTimeout(() => void this.runJob(id), delayMs);
    } finally {
      this.running.delete(id);
    }
  }

  /**
   * Replace job `id` with several jobs whose rendered text is at most `max`
   * chars: whole messages where they fit, long messages cut into pieces that
   * keep their speaker, message id and timestamp. Only called before the job
   * was ever stored, so no point needs removing. Returns false if it can't split.
   */
  private split(id: string, max: number): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    const pieces: BufferedMessage[] = [];
    for (const m of job.buf.messages) {
      // Room for the date line, the speaker and the "[long message, characters …]" label.
      const room = max - 20 - m.speaker.length - 70;
      if (room < MIN_SPLIT_CHARS / 2) return false;
      if (m.text.length <= room) { pieces.push(m); continue; }
      const base = m.span ?? { start: 0, end: m.text.length, total: m.text.length };
      let offset = base.start;
      for (const text of cutText(m.text, room)) {
        pieces.push({ ...m, text, span: { start: offset, end: offset + text.length, total: base.total } });
        offset += text.length;
      }
    }
    const groups: BufferedMessage[][] = [];
    for (const p of pieces) {
      const last = groups[groups.length - 1];
      if (last && renderChunk([...last, p]).length <= max) last.push(p);
      else groups.push([p]);
    }
    if (groups.length < 2) return false;
    const ids: string[] = [];
    for (const group of groups) {
      const newId = randomUUID();
      const chars = group.reduce((n, m) => n + m.text.length, 0);
      this.jobs.set(newId, {
        ...job,
        buf: { ...job.buf, messages: group, chars, timer: null },
        splitFrom: job.splitFrom ?? id,
      });
      ids.push(newId);
    }
    this.jobs.delete(id);
    this.failures.delete(id);
    this.persist();
    logActivity({
      kind: 'save',
      bot: this.botName,
      detail: `split an oversized chunk (${renderChunk(job.buf.messages).length} chars) into ${groups.length} parts of at most ${max} chars`,
      data: { messageIds: job.buf.messages.map(m => m.messageId).join(','), parts: groups.length },
    });
    for (const newId of ids) void this.runJob(newId);
    return true;
  }

  /**
   * Move a job that can never succeed out of the retry loop and into
   * data/quarantine-<bot>.jsonl, full text kept, so it can be fixed and
   * replayed by hand. If the file can't be written the job stays queued.
   */
  private quarantine(id: string, reason: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    try {
      appendFileSync(this.quarantinePath, JSON.stringify({
        ts: Date.now(), id, reason, ...job, buf: { ...job.buf, timer: null },
      }) + '\n');
    } catch (err) {
      console.error('[chunker] quarantine write failed, keeping the job queued:', (err as Error).message);
      return false;
    }
    this.jobs.delete(id);
    this.failures.delete(id);
    this.persist();
    logActivity({
      kind: 'error',
      bot: this.botName,
      detail: `quarantined a chunk that cannot be embedded (${job.buf.messages.length} msg(s)): ${reason}`,
      data: { messageIds: job.buf.messages.map(m => m.messageId).join(','), file: this.quarantinePath },
    });
    return true;
  }

  /** Chunks moved to the quarantine file (they are kept, not stored in Qdrant). */
  quarantinedCount(): number {
    if (!existsSync(this.quarantinePath)) return 0;
    return readFileSync(this.quarantinePath, 'utf-8').split('\n').filter(Boolean).length;
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.buffers.keys()].map(key => this.flush(key)));
  }

  /** Chunks accepted but not yet stored (waiting for a first attempt or a retry). */
  pendingCount(): number {
    return this.jobs.size;
  }

  bufferedCount(): number {
    let n = 0;
    for (const buf of this.buffers.values()) n += buf.messages.length;
    return n;
  }
}
