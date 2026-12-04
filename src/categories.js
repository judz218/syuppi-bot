export const defaultCategory = "その他";

export const categoryAliases = {
  "美容費": ["美容", "びよう"],
  "趣味費": ["趣味", "しゅみ"],
  "交際費": ["交際", "こうさい"],
  [defaultCategory]: []
};

const categories = new Map();
for (const [name, aliases] of Object.entries(categoryAliases)) {
  for (const label of [name, ...aliases]) categories.set(label.normalize("NFKC"), name);
}

export function resolveCategory(label) {
  return categories.get(label.normalize("NFKC").trim());
}
