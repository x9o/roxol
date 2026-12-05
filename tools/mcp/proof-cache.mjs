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
  const transcriptDir = path.join(directory, "transcripts");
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
    reviews.set(record.postId, record);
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
  for await (const review of readEntries(reviewDir, /^\d{17,20}\.json$/)) {
    const { image, ...record } = review;
    if (image !== undefined) await writeJson(path.join(reviewDir, `${record.postId}.json`), record);
    addReview(record);
  }

  function indexTranscript(entry) {
    archived.set(entry.attachment, entry);
    for (const key of entry.itemKeys) {
      if (!archivedByItem.has(key)) archivedByItem.set(key, new Map());
      archivedByItem.get(key).set(entry.attachment, entry);
    }
  }
  for await (const entry of readEntries(transcriptDir, /^\d{17,20}-\d{17,20}\.json$/)) indexTranscript(entry);

  async function saveTranscript(attachment, { postedAt, imageUrl, itemKeys = [] }, notes, completed) {
    const [, postId, attachmentId] = discordAttachment.exec(attachment);
    const previous = archived.get(attachment);
    const entry = { attachment, postId, postedAt, imageUrl, notes, completed,
      itemKeys: [...new Set([...(previous?.itemKeys ?? []), ...itemKeys])] };
    await writeJson(path.join(transcriptDir, `${postId}-${attachmentId}.json`), entry);
    indexTranscript(entry);
  }

  // Carry forward text from the earlier cache format before removing its generated image copies.
  for await (const entry of readEntries(imageDir, /^\d{17,20}-\d{17,20}\.json$/)) {
    if (entry.notes && !archived.has(entry.attachment)) {
      await saveTranscript(entry.attachment, entry, entry.notes, null);
    }
  }
  const oldImageFiles = (await readdir(imageDir)).filter((name) =>
    /^\d{17,20}-\d{17,20}(?:\.bin|\.json|(?:\.json)?\.[0-9a-f-]{36}\.tmp)$/.test(name));
  await Promise.all(oldImageFiles.map((name) => rm(path.join(imageDir, name), { force: true })));

  function readTranscript(attachment) {
    const match = discordAttachment.exec(attachment);
    if (!match) return null;
    const review = reviews.get(match[1]);
    const reference = archived.get(attachment);
    return review?.attachment === attachment ? { ...reference, ...review } : reference ?? null;
  }

  function transcriptPosts(item) {
    const posts = new Map();
    for (const entry of archivedByItem.get(targets.keyOf(item))?.values() ?? []) {
      const { postId, postedAt, attachment, notes, completed } = entry;
      if (!posts.has(postId)) posts.set(postId, { postId, postedAt, attachments: [], transcripts: [] });
      const post = posts.get(postId);
      post.attachments.push(attachment);
      post.transcripts.push({ attachment, notes, completed });
    }
    return [...posts.values()];
  }

  async function saveSearch(item, options, result, at, coveredThrough) {
    const entry = { item, options, result, at, coveredThrough };
    await writeJson(path.join(searchDir, `${item.kind}-${item.id}.json`), entry);
    searches.set(targets.keyOf(item), entry);
    return entry;
  }

  async function recordReview({ attachment, completed, notes, completedAtReported, offsetMinutes, baskets, robux, robuxBasis, tradeId },
    readEvidence) {
    const [, postId] = attachment.split(":");
    const evidence = readEvidence(attachment);
    const verified = completed === true && baskets && robux && robuxBasis;
    if (!verified) {
      if (!evidence) return { status: "image_not_opened", postId };
      await saveTranscript(attachment, evidence, notes, completed);
      return { status: "transcript_saved", postId };
    }
    if (reviews.has(postId)) return { status: "already_reviewed", postId };
    if (!evidence) return { status: "image_not_opened", postId };
    if (pendingReviews.has(postId)) {
      const result = await pendingReviews.get(postId);
      return result.status === "saved" ? { status: "already_reviewed", postId } : result;
    }
    const pending = (async () => {
      const review = { postId, attachment, source: `${proofOrigin.url}/${postId}`,
        postedAt: evidence.postedAt ?? new Date(Number((BigInt(postId) >> 22n) + 1420070400000n)).toISOString(),
        reviewedAt: new Date(now()).toISOString(), ...(evidence.imageUrl ? { imageUrl: evidence.imageUrl } : {}),
        completedAtReported, offsetMinutes: offsetMinutes ?? null, baskets, robux, robuxBasis, tradeId,
        ...(notes ? { notes } : {}), evidenceSha256: evidence.evidenceSha256,
        afterFees: proofRobux(baskets, robux.map((amount) => ({ amount, basis: robuxBasis }))) };
      await writeJson(path.join(reviewDir, `${postId}.json`), review);
      addReview(review);
      return { status: "saved", postId };
    })().finally(() => pendingReviews.delete(postId));
    pendingReviews.set(postId, pending);
    return pending;
  }

  return { get proofs() { return imported || reviews.size ? proofs : null; },
    searches, saveSearch, recordReview, readTranscript, transcriptPosts };
}

export function cacheProofSearch(readLive, store, { now = Date.now, refreshMs = hour } = {}) {
  const active = new Map([...store.searches].map(([key, { at }]) => [key, at]));
  const pending = new Map();
  const retry = new Map();
  const pendingImages = new Map();
  const opened = new Map();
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
    if (!pendingImages.has(attachment)) {
      const pending = (async () => {
        const image = await readLive.readImage?.(attachment);
        if (!image) return null;
        const { postedAt, imageUrl, itemKeys } = image;
        const evidenceSha256 = [createHash("sha256").update(image.bytes).digest("hex")];
        opened.delete(attachment);
        opened.set(attachment, { postedAt, imageUrl, itemKeys, evidenceSha256, expires: now() + 30 * minute });
        if (opened.size > 128) opened.delete(opened.keys().next().value);
        return image;
      })().finally(() => pendingImages.delete(attachment));
      pendingImages.set(attachment, pending);
    }
    return pendingImages.get(attachment);
  }

  function readEvidence(attachment) {
    const evidence = opened.get(attachment);
    return evidence?.expires > now() ? evidence : null;
  }

  return Object.assign(read, { readImage, readEvidence, readTranscript: store.readTranscript,
    transcriptPosts: store.transcriptPosts, refreshActive, stop: () => { stopped = true; } });
}
