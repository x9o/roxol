import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import targets from "../../extension/shared/market_targets.js";
import overpay from "../../extension/shared/item-overpay.js";
import { discordAttachment, indexProof, proofOrigin, proofRobux } from "./proofs.mjs";

const hour = 60 * 60_000;
const minute = 60_000;
const proofWindow = overpay.recentDays * 24 * hour;
// Discord can index posts shortly after they were posted.
const indexOverlap = 5 * minute;

async function writeJson(file, record) {
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, JSON.stringify(record), { flag: "wx" });
    await rename(staged, file);
  } finally {
    await rm(staged, { force: true });
  }
}

async function* readEntries(dir, filename) {
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    if (!filename.test(name)) continue;
    try {
      yield JSON.parse(await readFile(path.join(dir, name), "utf8"));
    } catch (error) {
      console.error("Could not load Roxol proof cache entry:", name, error.code ?? error.name);
    }
  }
}

export async function openProofCache(directory, imported, now = Date.now) {
  const searchDir = path.join(directory, "searches");
  const reviewDir = path.join(directory, "reviews");
  const imageDir = path.join(directory, "images");
  const searches = new Map();
  const reviews = new Map();
  const archived = new Map();
  const archivedByItem = new Map();
  const pendingReviews = new Map();
  const proofs = { cacheOnly: !imported, loadedAt: imported?.loadedAt ?? now(),
    records: [...(imported?.records ?? [])], byItem: new Map() };
  for (const record of proofs.records) indexProof(proofs.byItem, record, record.baskets);

  function addReview(review) {
    const { image, ...record } = review;
    reviews.set(record.postId, record.attachment);
    const previous = proofs.records.filter(({ postId }) => postId === record.postId);
    if (previous.length) {
      for (const old of previous) {
        for (const key of new Set(old.baskets.flat().map(targets.keyOf))) {
          const remaining = proofs.byItem.get(key).filter(({ postId }) => postId !== record.postId);
          if (remaining.length) proofs.byItem.set(key, remaining);
          else proofs.byItem.delete(key);
        }
      }
      proofs.records = proofs.records.filter(({ postId }) => postId !== record.postId);
    }
    proofs.records.push(record);
    indexProof(proofs.byItem, record, record.baskets);
    proofs.loadedAt = Math.max(proofs.loadedAt, Date.parse(record.reviewedAt));
  }
  for await (const entry of readEntries(searchDir, /^(asset|bundle)-[1-9]\d{0,19}\.json$/)) {
    searches.set(targets.keyOf(entry.item), entry);
  }
  for await (const review of readEntries(reviewDir, /^\d{17,20}\.json$/)) addReview(review);

  function indexArchive(entry) {
    archived.set(entry.attachment, entry);
    for (const key of entry.itemKeys) {
      if (!archivedByItem.has(key)) archivedByItem.set(key, new Map());
      archivedByItem.get(key).set(entry.attachment, entry);
    }
  }
  for await (const entry of readEntries(imageDir, /^\d{17,20}-\d{17,20}\.json$/)) indexArchive(entry);

  async function archiveImage(attachment, image) {
    const match = discordAttachment.exec(attachment);
    if (!match || archived.has(attachment)) return false;
    const [, postId, attachmentId] = match;
    const file = path.join(imageDir, `${postId}-${attachmentId}`);
    const staged = file + "." + randomUUID() + ".tmp";
    const { mime, imageUrl, postedAt, content, notes, itemKeys = [] } = image;
    const entry = { attachment, postId, mime, imageUrl, postedAt, content, notes, itemKeys, openedAt: new Date(now()).toISOString() };
    try {
      await writeFile(staged, image.bytes, { flag: "wx" });
      await rename(staged, file + ".bin");
      await writeJson(file + ".json", entry);
    } finally {
      await rm(staged, { force: true });
    }
    indexArchive(entry);
    return true;
  }

  async function readArchivedImage(attachment) {
    const entry = archived.get(attachment);
    if (!entry) return null;
    const [, postId, attachmentId] = discordAttachment.exec(attachment);
    try {
      const bytes = await readFile(path.join(imageDir, `${postId}-${attachmentId}.bin`));
      return { bytes, ...entry };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      archived.delete(attachment);
      for (const key of entry.itemKeys) archivedByItem.get(key)?.delete(attachment);
      return null;
    }
  }

  function archivedPosts(item) {
    const posts = new Map();
    for (const entry of archivedByItem.get(targets.keyOf(item))?.values() ?? []) {
      const { postId, postedAt, content, attachment, notes, openedAt } = entry;
      if (!posts.has(postId)) posts.set(postId, { postId, postedAt, content, attachments: [], archivedImages: [] });
      const post = posts.get(postId);
      post.attachments.push(attachment);
      post.archivedImages.push({ attachment, openedAt, ...(notes ? { notes } : {}) });
    }
    return [...posts.values()];
  }

  async function saveSearch(item, options, result, at, coveredThrough) {
    const entry = { item, options, result, at, coveredThrough };
    await writeJson(path.join(searchDir, `${item.kind}-${item.id}.json`), entry);
    searches.set(targets.keyOf(item), entry);
    return entry;
  }

  async function recordReview({ attachment, completedAtReported, offsetMinutes, baskets, robux, robuxBasis, tradeId },
    readImage) {
    const [, postId] = attachment.split(":");
    if (reviews.has(postId)) return { status: "already_reviewed", postId };
    if (pendingReviews.has(postId)) {
      const result = await pendingReviews.get(postId);
      return result.status === "saved" ? { status: "already_reviewed", postId } : result;
    }
    const pending = (async () => {
      const image = await readImage(attachment);
      if (!image) return { status: "image_unavailable", postId };
      const evidenceSha256 = [createHash("sha256").update(image.bytes).digest("hex")];
      const review = { postId, attachment, source: `${proofOrigin.url}/${postId}`,
        postedAt: image.postedAt ?? new Date(Number((BigInt(postId) >> 22n) + 1420070400000n)).toISOString(),
        reviewedAt: new Date(now()).toISOString(), ...(image.imageUrl ? { imageUrl: image.imageUrl } : {}),
        completedAtReported, offsetMinutes: offsetMinutes ?? null, baskets, robux, robuxBasis, tradeId,
        evidenceSha256, afterFees: proofRobux(baskets, robux.map((amount) => ({ amount, basis: robuxBasis }))),
        ...(archived.has(attachment) ? {} : { image: { mime: image.mime, base64: image.bytes.toString("base64") } }) };
      await writeJson(path.join(reviewDir, `${postId}.json`), review);
      addReview(review);
      return { status: "saved", postId };
    })().finally(() => pendingReviews.delete(postId));
    pendingReviews.set(postId, pending);
    return pending;
  }

  async function readReviewedImage(attachment) {
    const [, postId] = attachment.split(":");
    if (reviews.get(postId) !== attachment) return null;
    const { image, imageUrl } = JSON.parse(await readFile(path.join(reviewDir, `${postId}.json`), "utf8"));
    return image ? { mime: image.mime, bytes: Buffer.from(image.base64, "base64"), imageUrl } : readArchivedImage(attachment);
  }

  return { get proofs() { return imported || reviews.size ? proofs : null; },
    searches, saveSearch, recordReview, readReviewedImage, archiveImage, readArchivedImage, archivedPosts };
}

export function cacheProofSearch(readLive, store, { now = Date.now, refreshMs = hour } = {}) {
  const active = new Map([...store.searches].map(([key, { at }]) => [key, at]));
  const pending = new Map();
  const retry = new Map();
  const pendingImages = new Map();
  let stopped = false;
  let refreshing = false;

  function refresh(item, options) {
    const key = targets.keyOf(item);
    if (pending.has(key)) return pending.get(key);
    const task = (async () => {
      const previous = store.searches.get(key);
      const before = now();
      const from = Math.max(before - proofWindow, (previous?.coveredThrough ?? before - proofWindow) - indexOverlap);
      const result = await readLive(item, { ...options, bounds: { from, before } });
      const records = new Map(previous?.result.records.map((post) => [post.postId, post]));
      for (const post of result.records ?? []) records.set(post.postId, post);
      const merged = [...records.values()].filter(({ postedAt }) => !postedAt || Date.parse(postedAt) >= before - proofWindow)
        .sort((a, b) => b.postId.length - a.postId.length || b.postId.localeCompare(a.postId));
      const coverageComplete = result.status === "ok" && !result.partial && !result.reason;
      const snapshot = { ...result, records: merged, count: merged.length };
      if (coverageComplete || result.status === "ok" && merged.length) {
        await store.saveSearch(item, options, snapshot, coverageComplete ? now() : previous?.at ?? before,
          coverageComplete ? before : previous?.coveredThrough).catch(reportError);
      }
      if (!coverageComplete) {
        const failure = result.partial && !result.reason ? { ...result, reason: "incomplete_proof_search" } : result;
        retry.set(key, { result: failure, until: Math.max(now() + minute, result.retryAt ?? 0) });
      } else {
        retry.delete(key);
      }
      return result.status === "ok" ? snapshot : result;
    })().finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  async function read(item, options = {}) {
    const key = targets.keyOf(item);
    active.set(key, now());
    const cached = store.searches.get(key);
    const failure = retry.get(key);
    if (!cached) return (failure?.until > now() ? failure.result : refresh(item, options));
    const stale = now() - cached.at >= refreshMs || Boolean(failure) || cached.coveredThrough == null;
    if (stale && !(failure?.until > now())) void refresh(item, { ...cached.options,
      ...Object.fromEntries(Object.entries(options).filter(([, value]) => value != null)) }).catch(reportError);
    readLive.restoreAttachments?.(cached.result, item);
    return { ...cached.result, ...(failure && { partial: true }), cache: { refreshedAt: new Date(cached.at).toISOString(), stale,
      ...(failure?.result.reason ? { refreshError: failure.result.reason } : {}) } };
  }

  async function refreshActive() {
    if (stopped || refreshing) return;
    refreshing = true;
    try {
      const due = [...active].sort((a, b) => b[1] - a[1]).filter(([key, used]) => {
        const entry = store.searches.get(key);
        return used >= now() - 24 * hour && entry && (now() - entry.at >= refreshMs || entry.coveredThrough == null) &&
          !(retry.get(key)?.until > now());
      }).slice(0, 4);
      for (const [key] of due) {
        if (stopped) break;
        const { item, options } = store.searches.get(key);
        const result = await refresh(item, options).catch(reportError);
        if ([401, 403, 429].includes(result?.httpStatus)) break;
      }
    } finally {
      refreshing = false;
    }
  }

  function reportError(error) {
    console.error("Could not refresh Roxol proof cache:", error.code ?? error.name);
  }

  async function readImage(attachment) {
    const saved = await store.readArchivedImage(attachment) ?? await store.readReviewedImage(attachment);
    if (!saved) {
      if (!pendingImages.has(attachment)) {
        const pending = (async () => {
          const image = await readLive.readImage?.(attachment);
          if (!image) return null;
          try {
            await store.archiveImage(attachment, image);
            return { ...image, archiveStatus: "saved" };
          } catch (error) {
            console.error("Could not archive Roxol proof image:", error.code ?? error.name);
            return { ...image, archiveStatus: "failed" };
          }
        })().finally(() => pendingImages.delete(attachment));
        pendingImages.set(attachment, pending);
      }
      return pendingImages.get(attachment);
    }
    const current = readLive.attachmentUrl?.(attachment) ?? saved.imageUrl;
    const expiry = current && new URL(current).searchParams.get("ex");
    const expired = /^[0-9a-f]+$/i.test(expiry ?? "") && parseInt(expiry, 16) * 1000 <= now();
    return { ...saved, imageUrl: expired ? undefined : current, archiveStatus: "saved" };
  }
  return Object.assign(read, { readImage, archivedPosts: store.archivedPosts, refreshActive, stop: () => { stopped = true; } });
}
