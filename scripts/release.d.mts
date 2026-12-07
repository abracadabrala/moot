export const REPOSITORY_URL: string;
export function formatLocalDate(date: Date): string;
export function rewriteChangelog(changelog: string, version: string, date: string): string;
export function setPinnedEngineVersion(text: string, version: string): string;
export { compareSemver } from './check-version.mjs';
