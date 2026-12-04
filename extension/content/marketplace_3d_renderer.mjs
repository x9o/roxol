import {
  API, Authentication, CACHE, FLAGS, OutfitModel, OutfitRenderer, RBXRenderer,
} from "../vendor/roavatar/renderer.mjs";
import { createHoverPreview } from "./marketplace_3d_hover.mjs";

const staticRigs = new Map([
  ["134202675113006", "RigR6.rbxm"],
  ["117612227055721", "RigR15.rbxm"],
]);
const auth = new Authentication();
const outfits = new Map();
const retryByOrigin = new Map();
let baseAvatar;
let setup;
let renderer;
let frame;
let queue = Promise.resolve();

FLAGS.ONLINE_ASSETS = true;
FLAGS.AUDIO_ENABLED = false;
// The renderer's default blob workers can be blocked by Roblox's CSP.
FLAGS.USE_WORKERS = false;
FLAGS.FETCH_FUNC = async (resource, options) => {
  const url = new URL(resource);
  if (url.href === chrome.runtime.getURL("vendor/roavatar/RigR6.rbxm") ||
      url.href === chrome.runtime.getURL("vendor/roavatar/RigR15.rbxm")) return fetch(url);
  if (url.protocol !== "https:") return new Response(null, { status: 403 });
  const rig = url.hostname === "assetdelivery.roblox.com" && staticRigs.get(url.searchParams.get("id"));
  if (rig) {
    const local = chrome.runtime.getURL("vendor/roavatar/" + rig);
    return Response.json({ locations: [{ location: local }] });
  }
  if (url.hostname !== "assetdelivery.roblox.com") {
    const retryAt = retryByOrigin.get(url.origin) ?? 0;
    if (Date.now() < retryAt) return rateLimited(retryAt);
    const response = await fetch(url, options);
    // RoAvatar's immediate retry gets a local response during the cooldown.
    if (response.status === 429) {
      const now = Date.now();
      const value = response.headers.get("Retry-After")?.trim();
      const deadline = /^\d+$/.test(value ?? "") ? now + Number(value) * 1000 : Date.parse(value);
      const next = Number.isFinite(deadline) ? Math.max(now + 1000, deadline) : now + 60_000;
      retryByOrigin.set(url.origin, Math.max(retryByOrigin.get(url.origin) ?? 0, next));
    }
    return response;
  }
  const result = await chrome.runtime.sendMessage({
    type: "roxol:marketplace-3d", url: url.href,
    headers: Object.fromEntries(new Headers(options?.headers)),
  });
  if (result?.status === 429) return rateLimited(result.retryAt);
  return Response.json(result?.data ?? null, { status: result?.status ?? 502 });
};
CACHE.Mesh.maxEntries = 150;
CACHE.AssetBuffer.maxEntries = 150;

function rateLimited(retryAt) {
  return new Response(null, {
    status: 429,
    headers: { "Retry-After": String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))) },
  });
}

function readBaseAvatar() {
  baseAvatar ??= API.Avatar.GetAvatarModel().then((avatar) => {
    if (avatar instanceof Response && avatar.status === 429) baseAvatar = undefined;
    const model = avatar instanceof Response ? new OutfitModel() : avatar;
    model.background = undefined;
    return model;
  }).catch(() => new OutfitModel());
  return baseAvatar;
}

function readOutfit({ kind, id }) {
  const key = `${kind}:${id}`;
  if (!outfits.has(key)) {
    const pending = readBaseAvatar().then(async (avatar) => {
      const model = avatar.clone();
      const added = await addItem(model, { kind, id });
      if (!added) throw new Error("Item unavailable");
      return model;
    });
    outfits.set(key, pending);
    pending.catch(() => { if (outfits.get(key) === pending) outfits.delete(key); });
    if (outfits.size > 20) outfits.delete(outfits.keys().next().value);
  }
  return outfits.get(key);
}

function addItem(model, { kind, id }) {
  return kind === "bundle"
    ? model.outfit.addBundleId(Number(id))
    : model.outfit.addAssetIdEconomy(Number(id));
}

async function getScene() {
  RBXRenderer.createLoadingIcon = false;
  setup ??= RBXRenderer.fullSetup(true, true, false);
  if (!await setup) throw new Error("WebGL unavailable");
  RBXRenderer.setBackgroundTransparent(true);
  if (RBXRenderer.firstScene.shadowPlane) RBXRenderer.firstScene.shadowPlane.visible = false;
  return RBXRenderer.firstScene;
}

export const hoverPreview = createHoverPreview({
  auth, getScene, readBaseAvatar,
  addItem: (model, { kind, id }) => kind === "bundle"
    ? model.outfit.addBundleId(Number(id))
    : model.outfit.addAssetId(Number(id), new Authentication()),
});

function loadModel(model, scene) {
  return new Promise((resolve, reject) => {
    let complete = false;
    const finish = (error) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      connections.forEach((connection) => connection.Disconnect());
      if (error) reject(new Error(error));
      else resolve();
    };
    const timer = setTimeout(() => finish("3D preview timed out"), 9000);
    const existing = Boolean(renderer);
    renderer ??= new OutfitRenderer(auth, model, scene);
    renderer.backgroundRenderer.affectSceneAppearance = false;
    renderer.doCameraUpdateOnLoad = true;
    const connections = [
      // Outfit success works without a rendered avatar background. Meshes keep
      // streaming into the scene while frames are drawn.
      renderer.onSuccess.Connect(() => finish()),
      renderer.onError.Connect(() => finish("Outfit unavailable")),
    ];
    if (existing) renderer.setOutfitModel(model);
  });
}

export function stop() {
  cancelAnimationFrame(frame);
  renderer?.stopAnimating();
  RBXRenderer.canvasContainer?.remove();
}

export function show(target, host, { signal }) {
  const outfit = readOutfit(target);
  const scene = getScene();
  const ready = Promise.all([outfit, scene]);
  ready.catch(() => {});
  const task = queue.then(async () => {
    if (signal.aborted) return;
    const [model, renderScene] = await ready;
    if (signal.aborted) return;
    await loadModel(model, renderScene);
    if (signal.aborted) return;
    const element = RBXRenderer.getRendererElement();
    element.classList.add("roxol-3d-canvas");
    element.querySelector("canvas").setAttribute("aria-label", "3D avatar preview");
    host.append(element);
    const controls = renderScene.controls;
    controls.enabled = true;
    renderScene.viewport = undefined;
    renderScene.scissor = undefined;
    let previousTime;
    function draw(now) {
      const { clientWidth: width, clientHeight: height } = host;
      if (signal.aborted || !host.isConnected || !width || !height) return;
      if (RBXRenderer.resolution[0] !== width || RBXRenderer.resolution[1] !== height) {
        RBXRenderer.setRendererSize(width, height);
      }
      controls.update(previousTime ? Math.min((now - previousTime) / 1000, 0.05) : 0);
      previousTime = now;
      RBXRenderer.animateAll(false);
      frame = requestAnimationFrame(draw);
    }
    draw(performance.now());
    const emote = model.outfit.assets.find((asset) => asset.assetType.name === "EmoteAnimation");
    if (emote) {
      renderer.startAnimating();
      void renderer.setMainAnimation(`emote.${emote.id}`).catch(() => {});
    }
    return (angle) => {
      const offset = renderScene.camera.position.clone().sub(controls.target);
      const x = offset.x * Math.cos(angle) + offset.z * Math.sin(angle);
      const z = offset.z * Math.cos(angle) - offset.x * Math.sin(angle);
      renderScene.camera.position.set(x + controls.target.x, offset.y + controls.target.y, z + controls.target.z);
      controls.update();
    };
  });
  queue = task.catch(() => {});
  return task;
}
