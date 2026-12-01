// concept-layout.js
// Units now start with Concept Art, with Normal and Shiny under it (board.js UNIT_TEMPLATE). This gives
// every unit card that's missing it the same, once, as Untasked. A card that already has a Concept Art
// task (some were added by hand, with "Base Art" and "Shiny Art") keeps it as it is; only a missing
// normal or shiny piece is added under it. Misc cards are left alone. Nothing is moved or deleted.

const B = require('./board');
const crypto = require('crypto');

const isConcept = n => /concept/i.test(n);
const isShiny = n => /shiny/i.test(n);
const isNormal = n => /normal|base/i.test(n) && !isShiny(n);

async function convert(prisma) {
  const cards = await prisma.$queryRawUnsafe(`SELECT id FROM "BoardCard" WHERE kind = 'unit'`);
  const all = await prisma.$queryRawUnsafe(`SELECT id, "cardId", "parentId", name FROM "BoardCardTask"`);
  const out = { cards: 0, added: 0 };
  const add = async (cardId, parentId, name) => {
    const id = crypto.randomUUID();
    await prisma.$executeRawUnsafe(`INSERT INTO "BoardCardTask" (id, identifier, "cardId", "parentId", name) VALUES ($1, $2, $3, $4, $5)`,
      id, await B.nextIdentifier(prisma), cardId, parentId, name);
    out.added++;
    return { id };
  };
  for (const { id: cardId } of cards) {
    const tasks = all.filter(t => t.cardId === cardId);
    const before = out.added;
    const concept = tasks.find(t => !t.parentId && isConcept(t.name)) || await add(cardId, null, 'Concept Art');
    const under = tasks.filter(t => t.parentId === concept.id);
    if (!under.some(t => isNormal(t.name))) await add(cardId, concept.id, 'Normal');
    if (!under.some(t => isShiny(t.name))) await add(cardId, concept.id, 'Shiny');
    if (out.added > before) out.cards++;
  }
  return out;
}

// Runs once: remembered in BoardSetting "conceptArtLayout".
async function convertOnce(prisma) {
  if (await B.getMeta('conceptArtLayout', prisma)) return null;
  const r = await convert(prisma);
  await B.setMeta('conceptArtLayout', { at: new Date(), ...r }, prisma);
  return r;
}

module.exports = { convert, convertOnce };
