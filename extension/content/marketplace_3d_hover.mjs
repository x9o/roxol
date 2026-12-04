// Hover routines from RoValra ItemRender.ts at 5ef3b02, with types stripped.
// The factory adapts scene mounting, navigation and asset requests to Roxol.
import { API, AssetTypes, CFrame, OutfitModel, OutfitRenderer, RBXRenderer } from "../vendor/roavatar/renderer.mjs";

export function createHoverPreview({ auth, getScene, readBaseAvatar, addItem }) {
    const HOVER_FRAME_TIME = 5;
    const HOVER_AUTO_SWITCH_ANIM_TIME = 3;
    const HOVER_CAMERA_ROTATION_SPEED = 120;
    const R6_ANIMATION_NAMES = ['idle', 'walk', 'jump', 'fall', 'climb'];
    const R15_ANIMATION_NAMES = ['idle', 'walk', 'run', 'jump', 'fall', 'climb', 'swim'];
    const ts = () => "Rotate preview";
    let ogAvatarData;
    let itemHoverScene;
    let itemHoverOutfitRenderer;
    let itemHoverOutfit;
    let currentHoveredItemElement;
    let lastCurrentHoveredItemElement;
    let currentHoveredItemThumbElement;
    let currentHoveredItemLink;
    let currentHoveredItemType;
    let currentHoveredItemLoading = false;
    let currentHoveredItemFrames = 0;
    let itemHoverCameraRotation = 0;
    let itemHoverCameraRotating = false;
    let itemHoverRotateButton;
    let itemHoverShouldAutoSwitchAnim = false;
    let itemHoverAutoSwitchAnimTimePassed = 0;
    let currentlyLoadingAssets = false;
    let hoverPreviewEnabled = false;
    let frame;
    let generation = 0;
    let hoveredTarget;
    let hoveredThumbnail;

    API.Events.OnLoadingAssets.Connect((loading) => {
        currentlyLoadingAssets = loading;
    });

    async function addItemFromLink(model, href, type) {
        const target = hoveredTarget;
        if (!target) return;
        try {
            if (type && target.kind === "asset") {
                model.outfit.removeAssetType(type);
                model.outfit.addAsset(Number(target.id), type, '');
                return;
            }
            const added = await addItem(model, target);
            if (added && currentHoveredItemLink === href) {
                currentHoveredItemType = model.outfit.getAssetId(Number(target.id))?.assetType.name;
            }
        } catch {
            // Keep the base avatar available if this item's metadata fails to load.
        }
    }

    function playAppropriateAnim(model, renderer) {
        const emote = model.outfit.assets.find((asset) => asset.assetType.name === 'EmoteAnimation');
        renderer.setMainAnimation(emote ? `emote.${emote.id}` : 'idle');
    }

    function stopItemHoverCameraRotation() {
        itemHoverCameraRotating = false;
    }

    function updateHoverRotateButton(bounds) {
        if (!itemHoverRotateButton) return;

        if (!bounds) {
            itemHoverRotateButton.style.display = 'none';
            return;
        }

        itemHoverRotateButton.style.display = 'flex';
        itemHoverRotateButton.style.left = bounds.right - 40 + 'px';
        itemHoverRotateButton.style.top = bounds.bottom - 40 + 'px';
    }

    function assetTypeToCamera(
        renderScene,
        outfitRenderer,
        assetType,
        rotation = 0,
    ) {
        const rig = outfitRenderer.currentRig;
        if (!rig) return;

        let isR6 = false;
        if (rig.FindFirstChild('Torso')) {
            isR6 = true;
        }

        let partName = isR6 ? 'Torso' : 'UpperTorso';
        let cameraMultiplier = 1;
        let yOffsetMultiplier = 0;
        let xOffsetMultiplier = 0;
        let zOffset = 3;

        switch (assetType) {
            //head overview
            case 'Hat':
            case 'HairAccessory':
            case 'Head':
            case 'DynamicHead':
            case 'EarAccessory':
            case 'EyeAccessory': {
                cameraMultiplier = 1;
                partName = 'Head';
                if (isR6) cameraMultiplier *= 0.5;
                break;
            }
            //face close up
            case 'FaceAccessory':
            case 'Face':
            case 'FaceMakeup':
            case 'LipMakeup':
            case 'EyeMakeup':
            case 'EyebrowAccessory':
            case 'EyelashAccessory': {
                cameraMultiplier = 0.75;
                partName = 'Head';
                if (isR6) cameraMultiplier *= 0.5;
                break;
            }
            //neck close up
            case 'NeckAccessory': {
                cameraMultiplier = 0.75;
                partName = 'Head';
                yOffsetMultiplier = -0.5;
                if (isR6) cameraMultiplier *= 0.5;
                break;
            }
            //shoulder view
            case 'ShoulderAccessory': {
                cameraMultiplier = 1;
                partName = 'Head';
                yOffsetMultiplier = -0.5;
                if (isR6) cameraMultiplier *= 0.5;
                break;
            }
            //back view
            case 'BackAccessory': {
                cameraMultiplier = -cameraMultiplier;
                partName = isR6 ? 'Torso' : 'UpperTorso';
                break;
            }
            //waist view
            case 'WaistAccessory': {
                cameraMultiplier = 0.6;
                partName = isR6 ? 'Torso' : 'UpperTorso';
                yOffsetMultiplier = -0.75;
                break;
            }
            //torso view
            case 'TShirt':
            case 'Shirt':
            case 'TShirtAccessory':
            case 'ShirtAccessory':
            case 'JacketAccessory':
            case 'SweaterAccessory':
            case 'FrontAccessory':
            case 'Torso': {
                cameraMultiplier = 0.8;
                partName = isR6 ? 'Torso' : 'UpperTorso';
                break;
            }
            //legs view
            case 'Pants':
            case 'PantsAccessory':
            case 'ShortsAccessory':
            case 'DressSkirtAccessory':
            case 'LeftShoeAccessory':
            case 'RightShoeAccessory':
            case 'LeftLeg':
            case 'RightLeg': {
                cameraMultiplier = 0.5;
                partName = isR6 ? 'Torso' : 'UpperTorso';
                yOffsetMultiplier = -1.1;
                break;
            }
            case 'RightArm': {
                cameraMultiplier = 0.5;
                partName = isR6 ? 'Torso' : 'UpperTorso';
                xOffsetMultiplier = 0.5;
                break;
            }
            case 'LeftArm': {
                cameraMultiplier = 0.5;
                partName = isR6 ? 'Torso' : 'UpperTorso';
                xOffsetMultiplier = -0.5;
                break;
            }
            case 'Gear':
            case 'Animation':
            case 'MoodAnimation':
            case 'ClimbAnimation':
            case 'DeathAnimation':
            case 'FallAnimation':
            case 'IdleAnimation':
            case 'JumpAnimation':
            case 'RunAnimation':
            case 'SwimAnimation':
            case 'WalkAnimation':
            case 'PoseAnimation':
            case 'EmoteAnimation': {
                //default
                break;
            }
        }

        //calculate camera cframe
        const part = rig.FindFirstChild(partName);

        if (part) {
            const partCF = (part.Prop('CFrame')).clone();
            partCF.Orientation = [0, 0, 0];
            const partSize = part.Prop('Size');
            const distance =
                Math.max(partSize.X, partSize.Y, partSize.Z) *
                zOffset *
                cameraMultiplier;
            const xOffset = partSize.X * xOffsetMultiplier;
            const rotationRadians = (rotation * Math.PI) / 180;
            const rotatedX =
                xOffset * Math.cos(rotationRadians) -
                -distance * Math.sin(rotationRadians);
            const rotatedZ =
                xOffset * Math.sin(rotationRadians) +
                -distance * Math.cos(rotationRadians);

            const targetPosition = [
                partCF.Position[0],
                partCF.Position[1] + partSize.Y * yOffsetMultiplier,
                partCF.Position[2],
            ];
            const cameraPosition = [
                targetPosition[0] + rotatedX,
                targetPosition[1],
                targetPosition[2] + rotatedZ,
            ];
            const cameraCF = CFrame.lookAt(cameraPosition, targetPosition);

            RBXRenderer.setCameraCFrame(cameraCF, renderScene);
        }
    }

    function loadCurrentHoveredItem() {
        const originalCurrentHoveredItemElement = currentHoveredItemElement;
        const targetLink = currentHoveredItemLink;
        if (!targetLink) return;
        const targetType = currentHoveredItemType;

        const buildHoverOutfit = ogAvatarData.clone();
        if (!itemHoverOutfitRenderer) return;
        itemHoverOutfitRenderer.setOutfitModel(buildHoverOutfit);
        itemHoverOutfitRenderer.setMainAnimation('idle');

        currentHoveredItemLoading = true;

        const originalIdleAnimation = buildHoverOutfit.outfit.assets.filter((v) => {
            return v.assetType.name === 'IdleAnimation';
        })[0]?.id;
        itemHoverShouldAutoSwitchAnim = false;
        itemHoverAutoSwitchAnimTimePassed = 0;

        addItemFromLink(buildHoverOutfit, targetLink, targetType).then(() => {
            if (
                currentHoveredItemElement !== originalCurrentHoveredItemElement ||
                currentHoveredItemLink !== targetLink
            )
                return;
            const newIdleAnimation = buildHoverOutfit.outfit.assets.filter((v) => {
                return v.assetType.name === 'IdleAnimation';
            })[0]?.id;
            if (originalIdleAnimation !== newIdleAnimation)
                itemHoverShouldAutoSwitchAnim = true;

            currentHoveredItemLoading = false;
            itemHoverOutfit = buildHoverOutfit;
            if (itemHoverOutfitRenderer) {
                itemHoverOutfitRenderer.setOutfitModel(itemHoverOutfit);
                playAppropriateAnim(itemHoverOutfit, itemHoverOutfitRenderer);
            }
        });
    }

    function removeCurrentHoveredItemData() {
        currentHoveredItemElement = undefined;
        currentHoveredItemThumbElement = undefined;
        currentHoveredItemLink = undefined;
        currentHoveredItemType = undefined;
        currentHoveredItemFrames = 0;
        itemHoverCameraRotating = false;
        itemHoverCameraRotation = 0;
        updateHoverRotateButton();
    }

    function createHoverRotateButton() {
        if (itemHoverRotateButton) {
            return;
        }

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'rovalra-hover-rotate-button';
        button.setAttribute('aria-label', ts('itemRender.rotatePreview'));
        button.innerHTML = `
            <svg focusable="false" aria-hidden="true" viewBox="0 0 24 24">
                <path d="M12 6v3l4-4-4-4v3c-4.42 0-8 3.58-8 8 0 1.57.46 3.03 1.24 4.26L6.7 14.8c-.45-.83-.7-1.79-.7-2.8 0-3.31 2.69-6 6-6m6.76 1.74L17.3 9.2c.44.84.7 1.79.7 2.8 0 3.31-2.69 6-6 6v-3l-4 4 4 4v-3c4.42 0 8-3.58 8-8 0-1.57-.46-3.03-1.24-4.26"></path>
            </svg>
        `;

        button.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        button.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            itemHoverCameraRotating = true;
            button.setPointerCapture?.(e.pointerId);
        });
        button.addEventListener('pointerup', stopItemHoverCameraRotation);
        button.addEventListener('pointercancel', stopItemHoverCameraRotation);
        button.addEventListener('lostpointercapture', stopItemHoverCameraRotation);
        button.addEventListener('mouseleave', () => {
            stopItemHoverCameraRotation();
            if (
                currentHoveredItemThumbElement &&
                !currentHoveredItemThumbElement.matches(':hover')
            ) {
                removeCurrentHoveredItemData();
            }
        });

        itemHoverRotateButton = button;
        document.body.appendChild(button);
    }

    function updateHoveredItemTypeFromThumbnail(
        itemThumbnailImageContainer,
    ) {
        if (itemThumbnailImageContainer) {
            const itemThumbnailImage = itemThumbnailImageContainer.children[0];
            if (
                itemThumbnailImage &&
                itemThumbnailImage instanceof HTMLImageElement &&
                itemThumbnailImage.src
            ) {
                const potentialAssetType = itemThumbnailImage.src.split('/')[6];
                if (AssetTypes.includes(potentialAssetType)) {
                    currentHoveredItemType = potentialAssetType;
                }
            }
        }
    }

    function step(deltaTime) {
        //current hovered item logic
        if (
            hoverPreviewEnabled &&
            currentHoveredItemElement &&
            currentHoveredItemThumbElement &&
            // RoAvatar can leave unrelated preload labels pending on a public page.
            (!currentlyLoadingAssets || !itemHoverOutfitRenderer.currentlyUpdating) &&
            itemHoverOutfitRenderer.currentRig &&
            !currentHoveredItemLoading &&
            currentHoveredItemFrames > HOVER_FRAME_TIME + 1
        ) {
            const itemHoverBounds =
                currentHoveredItemThumbElement.getBoundingClientRect();
            itemHoverScene.setRect(itemHoverBounds);
            updateHoverRotateButton(itemHoverBounds);
        } else {
            itemHoverScene.noRect();
            updateHoverRotateButton();
        }

        if (currentHoveredItemElement !== lastCurrentHoveredItemElement) {
            currentHoveredItemFrames = 0;
            lastCurrentHoveredItemElement = currentHoveredItemElement;
        }

        if (
            hoverPreviewEnabled &&
            currentHoveredItemElement &&
            currentHoveredItemFrames === HOVER_FRAME_TIME
        ) {
            loadCurrentHoveredItem();
        }

        if (hoverPreviewEnabled && currentHoveredItemElement) {
            currentHoveredItemFrames += 1;
        }

        if (itemHoverCameraRotating) {
            itemHoverCameraRotation =
                (itemHoverCameraRotation +
                    HOVER_CAMERA_ROTATION_SPEED * deltaTime) %
                360;
        }

        //update item hover camera
        if (itemHoverOutfitRenderer)
            assetTypeToCamera(
                itemHoverScene,
                itemHoverOutfitRenderer,
                currentHoveredItemType,
                itemHoverCameraRotation,
            );

        //update item hover animation (for animation packs)
        itemHoverAutoSwitchAnimTimePassed += deltaTime;
        if (
            itemHoverAutoSwitchAnimTimePassed >= HOVER_AUTO_SWITCH_ANIM_TIME &&
            itemHoverShouldAutoSwitchAnim
        ) {
            itemHoverAutoSwitchAnimTimePassed = 0;

            const animationNames =
                itemHoverOutfit.outfit.playerAvatarType === 'R15'
                    ? R15_ANIMATION_NAMES
                    : R6_ANIMATION_NAMES;
            const currentIndex = animationNames.indexOf(
                itemHoverOutfitRenderer?.animatorW?.data?.currentAnimation || '',
            );
            if (currentIndex > -1) {
                const nextIndex = (currentIndex + 1) % animationNames.length;
                itemHoverOutfitRenderer?.setMainAnimation(
                    animationNames[nextIndex],
                );
            }
        }
    }

    function stop() {
        generation++;
        if (!hoverPreviewEnabled) return;
        hoverPreviewEnabled = false;
        hoveredThumbnail?.classList.remove("roxol-3d-hover-ready");
        hoveredThumbnail = undefined;
        cancelAnimationFrame(frame);
        removeCurrentHoveredItemData();
        lastCurrentHoveredItemElement = undefined;
        currentHoveredItemLoading = false;
        itemHoverShouldAutoSwitchAnim = false;
        itemHoverScene.noRect();
        itemHoverOutfitRenderer.stopAnimating();
        const canvas = RBXRenderer.getRendererElement();
        canvas.classList.remove("roxol-3d-hover-canvas");
        canvas.style.removeProperty("visibility");
        canvas.style.removeProperty("clip-path");
        canvas.remove();
    }

    async function enter(thumbnail, href, target) {
        stop();
        const request = generation;
        const [model] = await Promise.all([readBaseAvatar(), getScene()]);
        if (request !== generation || !thumbnail.isConnected) return;
        ogAvatarData = model;
        if (!itemHoverScene) {
            itemHoverScene = RBXRenderer.addScene(false);
            RBXRenderer.setupScene(undefined, undefined, itemHoverScene);
            itemHoverScene.scene.background = null;
            if (itemHoverScene.plane) itemHoverScene.plane.visible = false;
            itemHoverScene.noRect();
            if (itemHoverScene.shadowPlane) itemHoverScene.shadowPlane.visible = false;
            itemHoverScene.wellLitDirectionalLightIntensity *= 1.5;
            itemHoverOutfit = new OutfitModel();
            itemHoverOutfitRenderer = new OutfitRenderer(auth, itemHoverOutfit, itemHoverScene);
            itemHoverOutfitRenderer.backgroundRenderer.affectSceneAppearance = false;
            createHoverRotateButton();
            updateHoverRotateButton();
        }
        currentHoveredItemElement = thumbnail;
        hoveredThumbnail = thumbnail;
        hoveredTarget = target;
        currentHoveredItemThumbElement = thumbnail;
        currentHoveredItemLink = href;
        currentHoveredItemType = undefined;
        updateHoveredItemTypeFromThumbnail(thumbnail.querySelector('.thumbnail-2d-container') || thumbnail);
        hoverPreviewEnabled = true;
        itemHoverOutfitRenderer.startAnimating();
        const canvas = RBXRenderer.getRendererElement();
        canvas.classList.add("roxol-3d-hover-canvas");
        canvas.style.visibility = "hidden";
        document.body.append(canvas);
        let lastFrameTime = performance.now();
        function animate(now) {
            if (!thumbnail.isConnected || !currentHoveredItemElement) {
                stop();
                return;
            }
            if (RBXRenderer.resolution[0] !== innerWidth || RBXRenderer.resolution[1] !== innerHeight) {
                RBXRenderer.setRendererSize(innerWidth, innerHeight);
            }
            RBXRenderer.firstScene.noRect();
            step((now - lastFrameTime) / 1000);
            const visible = itemHoverRotateButton.style.display === "flex";
            thumbnail.classList.toggle("roxol-3d-hover-ready", visible);
            canvas.style.visibility = visible ? "visible" : "hidden";
            if (visible) {
                const bounds = thumbnail.getBoundingClientRect();
                canvas.style.clipPath = `inset(${bounds.top}px ${innerWidth - bounds.right}px ${innerHeight - bounds.bottom}px ${bounds.left}px round 8px)`;
            }
            RBXRenderer.renderer.setScissorTest(false);
            RBXRenderer.renderer.clear();
            RBXRenderer.animateAll(false);
            lastFrameTime = now;
            frame = requestAnimationFrame(animate);
        }
        frame = requestAnimationFrame(animate);
    }
    return { enter, stop, isRotateButton: (element) => itemHoverRotateButton?.contains(element) };
}
