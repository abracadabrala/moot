export interface VersionCheckInput {
  packageVersion: string;
  pluginVersion: string;
  engineVersion: string | null;
  changelog: string;
  headTags: string[];
}

export interface EnginePinCheckInput {
  packageVersion: string;
  files: Record<string, string>;
}

export const PINNED_ENGINE_FILES: string[];
export function pinnedEngineVersion(plugin: unknown): string | null;
export function pinnedEngineVersions(text: string): string[];
export function checkEnginePins(input: EnginePinCheckInput): string[];
export function isValidSemver(version: string): boolean;
export function compareSemver(a: string, b: string): number;
export function hasUnreleasedSection(changelog: string): boolean;
export function firstReleasedHeading(changelog: string): string | null;
export function checkVersion(input: VersionCheckInput): string[];
