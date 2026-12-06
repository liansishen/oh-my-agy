import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import {
  flattenConfigOptionChoices,
  type AvailableCommand,
  type ConfigOption,
  type ConfigOptionChoice,
  type ConfigOptionEntry,
  type ConfigOptionGroup,
  type ModelInfo,
  type SessionMode,
  type SessionModeState,
  type SessionModelState,
  type SessionSummary,
} from '../acp/protocol';
import { getDataDir } from '../preview/store';

export const MODEL_CATALOG_CACHE_VERSION = 1 as const;
export const MODEL_CATALOG_CACHE_FILENAME = 'model_catalog.json';
export const SESSION_INDEX_CACHE_VERSION = 1 as const;
export const SESSION_INDEX_CACHE_FILENAME = 'sessions_index.json';
export const MAX_CACHED_SESSION_INDEX_ENTRIES = 500;

export interface ModelCatalogCache {
  readonly version: 1;
  readonly updatedAt: string;
  readonly agentVersion?: string;
  readonly configOptions: readonly ConfigOption[];
  readonly models?: SessionModelState;
  readonly modes?: SessionModeState;
  readonly modelThoughtLevels: Readonly<Record<string, readonly ConfigOptionChoice[]>>;
  readonly availableCommands?: readonly AvailableCommand[];
}

export interface SessionIndexCache {
  readonly version: 1;
  readonly updatedAt: string;
  readonly sessions: readonly SessionSummary[];
}

export interface ModelCachePathOptions {
  readonly dataDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly homedir?: string;
}

export interface BaselineControlDefaults {
  readonly modelId?: string;
  readonly thoughtLevel?: string;
  readonly modeId?: string;
}

export interface BuildModelCatalogCacheInput {
  readonly configOptions: readonly ConfigOption[];
  readonly models?: SessionModelState;
  readonly modes?: SessionModeState;
  readonly modelThoughtLevels: Readonly<Record<string, readonly ConfigOptionChoice[]>>;
  readonly availableCommands?: readonly AvailableCommand[];
  readonly baselineDefaults?: BaselineControlDefaults;
  readonly agentVersion?: string;
  readonly updatedAt?: string;
}

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function asNonEmptyString(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined;
}

function asOptionalDescription(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function sanitizeChoice(raw: unknown): ConfigOptionChoice | null {
  if (!isPlainRecord(raw)) return null;
  const value = asNonEmptyString(raw['value']);
  const name = asNonEmptyString(raw['name']);
  if (!value || !name) return null;
  const description = asOptionalDescription(raw['description']);
  return {
    value,
    name,
    ...(description !== undefined ? { description } : {}),
  };
}

function sanitizeConfigOptionEntry(raw: unknown): ConfigOptionEntry | null {
  if (!isPlainRecord(raw)) return null;
  if ('options' in raw && Array.isArray(raw['options'])) {
    const group = asNonEmptyString(raw['group']);
    const name = asNonEmptyString(raw['name']);
    if (!group || !name) return null;
    const options: ConfigOptionChoice[] = [];
    for (const child of raw['options']) {
      const sanitized = sanitizeChoice(child);
      if (sanitized) options.push(sanitized);
    }
    if (options.length === 0) return null;
    const result: ConfigOptionGroup = { group, name, options };
    return result;
  }
  return sanitizeChoice(raw);
}

function sanitizeConfigOption(raw: unknown): ConfigOption | null {
  if (!isPlainRecord(raw)) return null;
  const id = asNonEmptyString(raw['id']);
  const name = asNonEmptyString(raw['name']);
  const type = asNonEmptyString(raw['type']);
  const currentValue = raw['currentValue'];
  if (!id || !name || !type || typeof currentValue !== 'string' || !Array.isArray(raw['options'])) {
    return null;
  }
  const options: ConfigOptionEntry[] = [];
  for (const entry of raw['options']) {
    const sanitized = sanitizeConfigOptionEntry(entry);
    if (sanitized) options.push(sanitized);
  }
  const description = asOptionalDescription(raw['description']);
  const category = asNonEmptyString(raw['category']);
  return {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(category !== undefined ? { category } : {}),
    type,
    currentValue,
    options,
  };
}

function sanitizeModelState(raw: unknown): SessionModelState | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const currentModelId = raw['currentModelId'];
  if (typeof currentModelId !== 'string' || !Array.isArray(raw['availableModels'])) {
    return undefined;
  }
  const availableModels: ModelInfo[] = [];
  for (const entry of raw['availableModels']) {
    if (!isPlainRecord(entry)) continue;
    const modelId = asNonEmptyString(entry['modelId']);
    const name = asNonEmptyString(entry['name']);
    if (!modelId || !name) continue;
    const description = asOptionalDescription(entry['description']);
    availableModels.push({
      modelId,
      name,
      ...(description !== undefined ? { description } : {}),
    });
  }
  if (availableModels.length === 0) return undefined;
  return {
    currentModelId,
    availableModels,
  };
}

function sanitizeModeState(raw: unknown): SessionModeState | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const currentModeId = raw['currentModeId'];
  if (typeof currentModeId !== 'string' || !Array.isArray(raw['availableModes'])) {
    return undefined;
  }
  const availableModes: SessionMode[] = [];
  for (const entry of raw['availableModes']) {
    if (!isPlainRecord(entry)) continue;
    const id = asNonEmptyString(entry['id']);
    const name = asNonEmptyString(entry['name']);
    if (!id || !name) continue;
    const description = asOptionalDescription(entry['description']);
    availableModes.push({
      id,
      name,
      ...(description !== undefined ? { description } : {}),
    });
  }
  if (availableModes.length === 0) return undefined;
  return {
    currentModeId,
    availableModes,
  };
}

function sanitizeModelThoughtLevels(
  raw: unknown,
): Record<string, ConfigOptionChoice[]> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, ConfigOptionChoice[]> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (key.trim().length === 0 || FORBIDDEN_RECORD_KEYS.has(key)) continue;
    if (!Array.isArray(val)) continue;
    const choices: ConfigOptionChoice[] = [];
    for (const item of val) {
      const sanitized = sanitizeChoice(item);
      if (sanitized) choices.push(sanitized);
    }
    if (val.length === 0 || choices.length > 0) {
      result[key] = choices;
    }
  }
  return result;
}

export function sanitizeAvailableCommands(raw: unknown): AvailableCommand[] {
  if (!Array.isArray(raw)) return [];
  const result: AvailableCommand[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const rawName = asNonEmptyString(entry['name']);
    if (!rawName) continue;
    const name = rawName.trim().replace(/^\/+/, '');
    if (name.length === 0) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description =
      typeof entry['description'] === 'string' ? entry['description'].trim() : '';
    let hint: string | undefined;
    if (isPlainRecord(entry['input'])) {
      const rawHint = asNonEmptyString(entry['input']['hint']);
      if (rawHint) {
        hint = rawHint.trim();
      }
    }
    result.push({
      name,
      description,
      ...(hint !== undefined ? { input: { hint } } : {}),
    });
  }
  return result;
}

function parseTimestampMs(raw: string | undefined): number {
  if (!raw) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function sanitizeSessionSummary(raw: unknown): SessionSummary | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = asNonEmptyString(raw['sessionId']);
  if (!rawId) return null;
  const sessionId = rawId.trim();
  const cwd = raw['cwd'];
  if (typeof cwd !== 'string') return null;
  const title =
    typeof raw['title'] === 'string' && raw['title'].trim().length > 0
      ? raw['title'].trim()
      : undefined;
  const updatedAt =
    typeof raw['updatedAt'] === 'string' && raw['updatedAt'].trim().length > 0
      ? raw['updatedAt'].trim()
      : undefined;
  return {
    sessionId,
    cwd,
    ...(title !== undefined ? { title } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function hasAvailableModels(
  configOptions: readonly ConfigOption[],
  models: SessionModelState | undefined,
): boolean {
  const modelOpt =
    configOptions.find(opt => opt.id === 'model') ??
    configOptions.find(opt => opt.category === 'model');
  if (modelOpt && flattenConfigOptionChoices(modelOpt).length > 0) {
    return true;
  }
  return Boolean(models && models.availableModels.length > 0);
}

function getCacheFilePath(filename: string, options: ModelCachePathOptions = {}): string {
  if (options.dataDir) {
    return join(options.dataDir, filename);
  }
  const dir = getDataDir(options);
  const platform = options.platform ?? process.platform;
  return platform === 'win32'
    ? win32.join(dir, filename)
    : posix.join(dir, filename);
}

export function getModelCatalogCachePath(options: ModelCachePathOptions = {}): string {
  return getCacheFilePath(MODEL_CATALOG_CACHE_FILENAME, options);
}

export function getSessionIndexCachePath(options: ModelCachePathOptions = {}): string {
  return getCacheFilePath(SESSION_INDEX_CACHE_FILENAME, options);
}

export function parseModelCatalogCache(raw: unknown): ModelCatalogCache | null {
  if (!isPlainRecord(raw)) return null;
  if (raw['version'] !== MODEL_CATALOG_CACHE_VERSION) return null;

  const updatedAt =
    typeof raw['updatedAt'] === 'string' && raw['updatedAt'].trim().length > 0
      ? raw['updatedAt'].trim()
      : undefined;
  if (!updatedAt) return null;

  if (!Array.isArray(raw['configOptions'])) return null;
  const configOptions: ConfigOption[] = [];
  for (const entry of raw['configOptions']) {
    const sanitized = sanitizeConfigOption(entry);
    if (sanitized) configOptions.push(sanitized);
  }

  const models = raw['models'] !== undefined ? sanitizeModelState(raw['models']) : undefined;
  const modes = raw['modes'] !== undefined ? sanitizeModeState(raw['modes']) : undefined;

  if (raw['modelThoughtLevels'] !== undefined && !isPlainRecord(raw['modelThoughtLevels'])) {
    return null;
  }
  const modelThoughtLevels = sanitizeModelThoughtLevels(raw['modelThoughtLevels']);

  if (!hasAvailableModels(configOptions, models)) {
    return null;
  }

  const agentVersion =
    typeof raw['agentVersion'] === 'string' && raw['agentVersion'].trim().length > 0
      ? raw['agentVersion'].trim()
      : undefined;

  const availableCommands = sanitizeAvailableCommands(raw['availableCommands']);

  return {
    version: MODEL_CATALOG_CACHE_VERSION,
    updatedAt,
    ...(agentVersion !== undefined ? { agentVersion } : {}),
    configOptions,
    ...(models !== undefined ? { models } : {}),
    ...(modes !== undefined ? { modes } : {}),
    modelThoughtLevels,
    ...(availableCommands.length > 0 ? { availableCommands } : {}),
  };
}

export function extractBaselineControlDefaults(input: {
  readonly configOptions?: readonly ConfigOption[];
  readonly models?: SessionModelState;
  readonly modes?: SessionModeState;
}): BaselineControlDefaults | null {
  const opts = input.configOptions ?? [];
  const modelOpt =
    opts.find(opt => opt.id === 'model') ?? opts.find(opt => opt.category === 'model');
  const thoughtOpt =
    opts.find(opt => opt.id === 'thought_level') ??
    opts.find(opt => opt.category === 'thought_level');
  const modeOpt =
    opts.find(opt => opt.id === 'mode') ?? opts.find(opt => opt.category === 'mode');

  const modelId = asNonEmptyString(modelOpt?.currentValue) ?? asNonEmptyString(input.models?.currentModelId);
  const thoughtLevel = asNonEmptyString(thoughtOpt?.currentValue);
  const modeId = asNonEmptyString(modeOpt?.currentValue) ?? asNonEmptyString(input.modes?.currentModeId);

  if (!modelId && !thoughtLevel && !modeId) {
    return null;
  }
  return {
    ...(modelId ? { modelId } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(modeId ? { modeId } : {}),
  };
}

function applyBaselineDefaultsToCatalog(
  cache: ModelCatalogCache,
  defaults: BaselineControlDefaults,
): ModelCatalogCache {
  let configOptions = [...cache.configOptions];
  let models = cache.models;
  let modes = cache.modes;

  const modelOpt =
    configOptions.find(opt => opt.id === 'model') ??
    configOptions.find(opt => opt.category === 'model');
  const modelChoices = modelOpt ? flattenConfigOptionChoices(modelOpt) : [];
  const baselineModel = defaults.modelId?.trim();
  const modelExistsInConfig = Boolean(
    baselineModel && modelChoices.some(choice => choice.value === baselineModel),
  );
  const modelExistsInLegacy = Boolean(
    baselineModel && models?.availableModels.some(entry => entry.modelId === baselineModel),
  );

  if (baselineModel && (modelExistsInConfig || modelExistsInLegacy)) {
    const prevModelId = modelOpt?.currentValue;
    if (modelExistsInConfig) {
      configOptions = configOptions.map(opt =>
        opt.id === 'model' || opt.category === 'model'
          ? { ...opt, currentValue: baselineModel }
          : opt,
      );
    }
    if (modelExistsInLegacy && models) {
      models = { ...models, currentModelId: baselineModel };
    }

    if (modelExistsInConfig) {
      const hasKnownThoughtLevels = Object.prototype.hasOwnProperty.call(
        cache.modelThoughtLevels,
        baselineModel,
      );
      if (hasKnownThoughtLevels) {
        const knownChoices = cache.modelThoughtLevels[baselineModel] ?? [];
        if (knownChoices.length > 0) {
          const existingThoughtOpt = configOptions.find(
            opt => opt.id === 'thought_level' || opt.category === 'thought_level',
          );
          const baselineThought = defaults.thoughtLevel?.trim();
          const nextThoughtValue =
            (baselineThought && knownChoices.some(c => c.value === baselineThought)
              ? baselineThought
              : undefined) ??
            (existingThoughtOpt && knownChoices.some(c => c.value === existingThoughtOpt.currentValue)
              ? existingThoughtOpt.currentValue
              : undefined) ??
            knownChoices[0]!.value;
          const nextThoughtOpt: ConfigOption = existingThoughtOpt
            ? {
                ...existingThoughtOpt,
                currentValue: nextThoughtValue,
                options: knownChoices.map(c => ({ ...c })),
              }
            : {
                id: 'thought_level',
                name: 'Thought Level',
                category: 'thought_level',
                type: 'select',
                currentValue: nextThoughtValue,
                options: knownChoices.map(c => ({ ...c })),
              };
          configOptions = existingThoughtOpt
            ? configOptions.map(opt =>
                opt.id === 'thought_level' || opt.category === 'thought_level' ? nextThoughtOpt : opt,
              )
            : [...configOptions, nextThoughtOpt];
        } else {
          configOptions = configOptions.filter(
            opt => opt.id !== 'thought_level' && opt.category !== 'thought_level',
          );
        }
      } else if (prevModelId === baselineModel && defaults.thoughtLevel?.trim()) {
        const baselineThought = defaults.thoughtLevel.trim();
        configOptions = configOptions.map(opt => {
          if (opt.id !== 'thought_level' && opt.category !== 'thought_level') return opt;
          const choices = flattenConfigOptionChoices(opt);
          return choices.some(c => c.value === baselineThought)
            ? { ...opt, currentValue: baselineThought }
            : opt;
        });
      }
    }
  }

  const baselineMode = defaults.modeId?.trim();
  if (baselineMode) {
    const modeOpt =
      configOptions.find(opt => opt.id === 'mode') ??
      configOptions.find(opt => opt.category === 'mode');
    const modeExistsInConfig = Boolean(
      modeOpt && flattenConfigOptionChoices(modeOpt).some(choice => choice.value === baselineMode),
    );
    const modeExistsInLegacy = Boolean(
      modes?.availableModes.some(entry => entry.id === baselineMode),
    );
    if (modeExistsInConfig) {
      configOptions = configOptions.map(opt =>
        opt.id === 'mode' || opt.category === 'mode' ? { ...opt, currentValue: baselineMode } : opt,
      );
    }
    if (modeExistsInLegacy && modes) {
      modes = { ...modes, currentModeId: baselineMode };
    }
  }

  return {
    ...cache,
    configOptions,
    ...(models !== undefined ? { models } : {}),
    ...(modes !== undefined ? { modes } : {}),
  };
}

export function buildModelCatalogCache(
  input: BuildModelCatalogCacheInput,
): ModelCatalogCache | null {
  const parsed = parseModelCatalogCache({
    version: MODEL_CATALOG_CACHE_VERSION,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
    agentVersion: input.agentVersion,
    configOptions: input.configOptions,
    models: input.models,
    modes: input.modes,
    modelThoughtLevels: input.modelThoughtLevels,
    availableCommands: input.availableCommands,
  });
  if (!parsed) return null;
  return input.baselineDefaults
    ? applyBaselineDefaultsToCatalog(parsed, input.baselineDefaults)
    : parsed;
}

export function parseSessionIndexCache(raw: unknown): SessionIndexCache | null {
  if (!isPlainRecord(raw)) return null;
  if (raw['version'] !== SESSION_INDEX_CACHE_VERSION) return null;

  const updatedAt =
    typeof raw['updatedAt'] === 'string' && raw['updatedAt'].trim().length > 0
      ? raw['updatedAt'].trim()
      : undefined;
  if (!updatedAt) return null;

  if (!Array.isArray(raw['sessions'])) return null;
  const byId = new Map<string, SessionSummary>();
  for (const entry of raw['sessions']) {
    const sanitized = sanitizeSessionSummary(entry);
    if (!sanitized) continue;
    const existing = byId.get(sanitized.sessionId);
    if (!existing) {
      byId.set(sanitized.sessionId, sanitized);
    } else {
      const existingTs = parseTimestampMs(existing.updatedAt ?? undefined);
      const nextTs = parseTimestampMs(sanitized.updatedAt ?? undefined);
      if (nextTs > existingTs) {
        byId.set(sanitized.sessionId, sanitized);
      }
    }
  }

  const sessions = [...byId.values()]
    .sort((a, b) => {
      const ta = parseTimestampMs(a.updatedAt ?? undefined);
      const tb = parseTimestampMs(b.updatedAt ?? undefined);
      return ta !== tb ? tb - ta : 0;
    })
    .slice(0, MAX_CACHED_SESSION_INDEX_ENTRIES);

  return {
    version: SESSION_INDEX_CACHE_VERSION,
    updatedAt,
    sessions,
  };
}

export function buildSessionIndexCache(
  sessions: readonly SessionSummary[],
  updatedAt?: string,
): SessionIndexCache | null {
  return parseSessionIndexCache({
    version: SESSION_INDEX_CACHE_VERSION,
    updatedAt: updatedAt ?? new Date().toISOString(),
    sessions,
  });
}

async function writeJsonFileAtomically(
  filePath: string,
  payload: unknown,
  options: ModelCachePathOptions = {},
): Promise<boolean> {
  const dir = options.dataDir ?? getDataDir(options);
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;

  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    try {
      await rename(tmpPath, filePath);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EEXIST')) {
        await unlink(filePath).catch(() => {});
        await rename(tmpPath, filePath);
      } else {
        throw err;
      }
    }
    return true;
  } catch {
    await unlink(tmpPath).catch(() => {});
    return false;
  }
}

export function loadModelCatalogCacheSync(
  options: ModelCachePathOptions = {},
): ModelCatalogCache | null {
  try {
    const filePath = getModelCatalogCachePath(options);
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    const content = readFileSync(filePath, 'utf8');
    return parseModelCatalogCache(JSON.parse(content));
  } catch {
    return null;
  }
}

export async function loadModelCatalogCache(
  options: ModelCachePathOptions = {},
): Promise<ModelCatalogCache | null> {
  try {
    const filePath = getModelCatalogCachePath(options);
    const content = await readFile(filePath, 'utf8');
    return parseModelCatalogCache(JSON.parse(content));
  } catch {
    return null;
  }
}

export async function saveModelCatalogCache(
  cache: ModelCatalogCache,
  options: ModelCachePathOptions = {},
): Promise<boolean> {
  const sanitized = parseModelCatalogCache(cache);
  if (!sanitized) return false;
  return writeJsonFileAtomically(getModelCatalogCachePath(options), sanitized, options);
}

export async function clearModelCatalogCache(
  options: ModelCachePathOptions = {},
): Promise<void> {
  try {
    const filePath = getModelCatalogCachePath(options);
    await unlink(filePath);
  } catch {
  }
}

export async function loadSessionIndexCache(
  options: ModelCachePathOptions = {},
): Promise<SessionIndexCache | null> {
  try {
    const filePath = getSessionIndexCachePath(options);
    const content = await readFile(filePath, 'utf8');
    return parseSessionIndexCache(JSON.parse(content));
  } catch {
    return null;
  }
}

export async function saveSessionIndexCache(
  cache: SessionIndexCache,
  options: ModelCachePathOptions = {},
): Promise<boolean> {
  const sanitized = parseSessionIndexCache(cache);
  if (!sanitized) return false;
  return writeJsonFileAtomically(getSessionIndexCachePath(options), sanitized, options);
}

export async function clearSessionIndexCache(
  options: ModelCachePathOptions = {},
): Promise<void> {
  try {
    const filePath = getSessionIndexCachePath(options);
    await unlink(filePath);
  } catch {
  }
}
