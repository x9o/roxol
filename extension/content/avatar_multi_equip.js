(() => {
  if (!/^\/(?:[^/]+\/)?my\/avatar\/?$/i.test(location.pathname)) return;

  // RoValra's Avatar Editor hook. Roblox still saves the outfit and refreshes the preview.
  const rigidTypes = new Set([8, 41, 42, 43, 44, 45, 46, 47, 57, 58]);
  const layeredTypes = new Set([64, 65, 66, 67, 68, 69, 70, 71, 72]);
  const groupFor = (asset) => {
    const type = Number(asset?.assetType?.id);
    if (rigidTypes.has(type)) return rigidTypes;
    if (layeredTypes.has(type)) return layeredTypes;
  };
  const wrappers = new WeakMap();
  const wrapped = new WeakSet();

  function wrapAddAsset(original) {
    if (typeof original !== "function" || wrapped.has(original)) return original;
    if (wrappers.has(original)) return wrappers.get(original);

    function addAsset(asset, currentAssets) {
      const group = groupFor(asset);
      if (!asset?.id || !group || !Array.isArray(currentAssets)) {
        return Reflect.apply(original, this, arguments);
      }

      // Keep the most recently equipped items when this group reaches its limit.
      let remaining = 9;
      const next = currentAssets.toReversed().filter((item) =>
        String(item?.id) !== String(asset.id) && (groupFor(item) !== group || remaining-- > 0)
      );
      next.reverse().push(asset);
      return next;
    }

    wrappers.set(original, addAsset);
    wrapped.add(addAsset);
    return addAsset;
  }

  const defineProperty = Object.defineProperty;

  // Older editor builds expose a Roblox service. Newer ones define a module export.
  function watchAssignment(object, key, onValue) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    let value = object[key];
    if (descriptor && (!descriptor.configurable || !descriptor.writable)) {
      onValue(value);
      return;
    }
    defineProperty(object, key, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get: () => value,
      set(next) {
        value = next;
        onValue(next);
      }
    });
    onValue(value);
  }

  const watched = new WeakSet();
  watchAssignment(window, "Roblox", (roblox) => {
    if (!roblox || typeof roblox !== "object" || watched.has(roblox)) return;
    watched.add(roblox);
    watchAssignment(roblox, "AvatarAccoutrementService", (service) => {
      const original = service?.addAssetToAvatar;
      if (typeof original !== "function") return;
      Reflect.set(service, "addAssetToAvatar", wrapAddAsset(original));
    });
  });

  Object.defineProperty = function (object, key, descriptor) {
    if (key === "addAssetToAvatar" && descriptor) {
      if (typeof descriptor.get === "function") {
        const get = descriptor.get;
        descriptor = { ...descriptor, get() { return wrapAddAsset(get.call(this)); } };
      } else if (typeof descriptor.value === "function") {
        descriptor = { ...descriptor, value: wrapAddAsset(descriptor.value) };
      }
    }
    return defineProperty(object, key, descriptor);
  };
})();
