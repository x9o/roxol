import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { discordAttachment, indexProof, proofAttachment, proofRobux } from "./proofs.mjs";

const id = z.string().regex(/^[1-9]\d{0,19}$/);
const kind = z.enum(["asset", "bundle"]);
const amount = z.number().int().min(0).max(1_000_000_000_000).nullable();
const shownItem = z.strictObject({
  name: z.string().trim().min(1).max(150).nullable(),
  id: id.nullable(),
  kind: kind.nullable(),
  quantity: z.number().int().min(1).max(20).nullable(),
  serial: id.nullable(),
  rap: amount,
  value: amount,
  displayedPrice: amount,
});
const payment = z.strictObject({ amount, basis: z.enum(["offered", "after_fee", "unknown"]) });
const itemTotals = z.strictObject({ rap: amount, value: amount, displayedPrice: amount });
const indexedItem = shownItem.extend({ id, kind, quantity: z.number().int().min(1).max(20) });
const target = z.strictObject({ id, kind });
const saved = z.strictObject({
  postId: z.string().regex(/^\d{17,20}$/),
  tradeId: id.optional(),
  postedAt: z.iso.datetime().nullable(),
  attachment: proofAttachment,
  evidenceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  baskets: z.tuple([z.array(indexedItem).max(20), z.array(indexedItem).max(20)]),
  payments: z.tuple([payment, payment]),
  itemTotals: z.tuple([itemTotals, itemTotals]),
  aliases: z.array(target),
}).refine(({ attachment, postId }) => !discordAttachment.test(attachment) ||
  discordAttachment.exec(attachment)[1] === postId, "Discord attachment must belong to the indexed post.");
function screenshot(record) {
  const { baskets, payments, itemTotals, attachment, evidenceSha256, postedAt, tradeId } = record;
  return { status: "indexed", attachment, evidenceSha256, postedAt, ...(tradeId ? { tradeId } : {}), baskets, itemTotals, priceBasis: "screenshot",
    afterFees: proofRobux(baskets, payments, itemTotals) };
}

export async function createScreenshotIndex(directory) {
  const byItem = new Map();
  const byPost = new Map();

  function add(record) {
    if (!byPost.has(record.postId)) byPost.set(record.postId, new Map());
    const images = byPost.get(record.postId);
    if (images.has(record.attachment)) return;
    images.set(record.attachment, screenshot(record));
    indexProof(byItem, record, [...record.baskets, record.aliases]);
  }

  if (directory) {
    const names = await readdir(directory).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    for (const name of names) {
      if (!/^\d{17,20}-(?:discord-\d{17,20}|\d{5,32})\.json$/.test(name)) continue;
      const record = saved.parse(JSON.parse(await readFile(path.join(directory, name), "utf8")));
      add(record);
    }
  }

  return {
    byItem,
    forPost: (postId) => [...(byPost.get(postId)?.values() ?? [])],
  };
}
