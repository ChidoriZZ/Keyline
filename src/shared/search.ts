export interface Searchable {
  name: string;
  alias: string;
  location: string;
}

function normalize(value: string) {
  return value.normalize("NFKC").toLocaleLowerCase();
}

function matchScore(value: string, query: string) {
  if (value === query) return 0;
  if (value.startsWith(query)) return 1;
  if (value.includes(query)) return 2;
  const words = value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length > 1 && words.map((word) => word[0]).join("").startsWith(query)) return 3;
  if (words.join("").startsWith(query)) return 4;
  return Infinity;
}

export function searchEntries<T extends Searchable>(entries: T[], input: string) {
  const query = normalize(input.trim().replace(/\s+/g, " "));
  return entries
    .map((entry) => ({
      entry,
      score: query ? Math.min(matchScore(normalize(entry.name), query), matchScore(normalize(entry.alias), query)) : 0,
    }))
    .filter(({ score }) => Number.isFinite(score))
    .sort((a, b) => a.score - b.score);
}
