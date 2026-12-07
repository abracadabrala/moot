export interface VersionCheckInput {
  packageVersion: string;
  pluginVersion: string;
  changelog: string;
  headTags: string[];
}

export function isValidSemver(version: string): boolean;
export function compareSemver(a: string, b: string): number;
export function hasUnreleasedSection(changelog: string): boolean;
export function firstReleasedHeading(changelog: string): string | null;
export function checkVersion(input: VersionCheckInput): string[];
