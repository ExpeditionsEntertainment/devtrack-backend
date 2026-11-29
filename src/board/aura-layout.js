// aura-layout.js
// Aura used to be a task of its own on each unit (with "Shiny" under it). It's now a subtask beside
// the textures:
//   Mesh > Texture, Aura   and   Shiny Mesh > Shiny Texture, Shiny Aura
// This moves every unit card over once, keeping each task's status, developer, history, deliveries
// and number (it moves and renames tasks; it never deletes one). A piece a card was missing is
// added as Untasked. Runs after shiny-layout.js, so Mesh and Shiny Mesh are already top-level tasks.

const B = require('./board');
const crypto = require('crypto');

const isShiny = n => /shiny/i.test(n);
const isAura = n => /aura/i.test(n);
const isMesh = n => /mesh|model/i.test(n) && !/texture/i.test(n);

async function convert(prisma) {
  const cards = await prisma.$queryRawUnsafe(`SELECT id FROM "BoardCard" WHERE kind = 'unit'`);
  const all = await prisma.$queryRawUnsafe(`SELECT id, "cardId", "parentId", name FROM "BoardCardTask"`);
  const out = { cards: 0, moved: 0, added: 0 };

  const move = async (t, parentId, name) => {
    if (t.parentId === parentId && t.name === name) return;
    await prisma.$executeRawUnsafe(`UPDATE "BoardCardTask" SET "parentId" = $2, name = $3, "updatedAt" = now() WHERE id = $1`, t.id, parentId, name);
    t.parentId = parentId; t.name = name; out.moved++;
  };
  const add = async (cardId, parentId, name) => {
    const id = crypto.randomUUID();
    await prisma.$executeRawUnsafe(`INSERT INTO "BoardCardTask" (id, identifier, "cardId", "parentId", name) VALUES ($1, $2, $3, $4, $5)`,
      id, await B.nextIdentifier(prisma), cardId, parentId, name);
    out.added++;
    return { id, cardId, parentId, name };
  };

  for (const { id: cardId } of cards) {
    const tasks = all.filter(t => t.cardId === cardId);
    const top = tasks.filter(t => !t.parentId);
    const kids = id => tasks.filter(t => id && t.parentId === id);
    let mesh = top.find(t => !isShiny(t.name) && isMesh(t.name));
    let shinyMesh = top.find(t => isShiny(t.name) && isMesh(t.name));
    const aura = top.find(t => !isShiny(t.name) && isAura(t.name))
      || tasks.find(t => t.parentId && !isShiny(t.name) && isAura(t.name));
    // The shiny aura: "Shiny Aura" anywhere, or the old "Shiny" under Aura.
    const shinyAura = tasks.find(t => isShiny(t.name) && isAura(t.name))
      || kids(aura?.id).find(t => isShiny(t.name));
    if (!mesh && !shinyMesh && !aura && !shinyAura) continue;

    mesh = mesh || await add(cardId, null, 'Mesh');
    shinyMesh = shinyMesh || await add(cardId, null, 'Shiny Mesh');
    if (aura) {
      // Aura becomes a subtask, so anything else under it moves up to Mesh (a subtask can't have its own).
      for (const k of kids(aura.id).filter(k => k !== shinyAura)) await move(k, mesh.id, k.name);
      await move(aura, mesh.id, aura.name);
    } else await add(cardId, mesh.id, 'Aura');
    if (shinyAura) await move(shinyAura, shinyMesh.id, 'Shiny Aura');
    else await add(cardId, shinyMesh.id, 'Shiny Aura');
    out.cards++;
  }
  return out;
}

// Runs once: remembered in BoardSetting "auraLayout".
async function convertOnce(prisma) {
  if (await B.getMeta('auraLayout', prisma)) return null;
  const r = await convert(prisma);
  await B.setMeta('auraLayout', { at: new Date(), ...r }, prisma);
  return r;
}

module.exports = { convert, convertOnce };
