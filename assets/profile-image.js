// Uses the existing Auth client. No credentials, public bucket or localStorage.
(() => {
  "use strict";
  const bucket = "movie-log-profile-images", table = "user_profile_images";
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  const dialog = document.getElementById("profileImageDialog");
  const byId = id => document.getElementById(id);
  const frame = byId("profileCropFrame"), image = byId("profileCropImage"), placeholder = byId("profileCropPlaceholder");
  const fileInput = byId("profileImageFile"), zoom = byId("profileImageZoom"), zoomText = byId("profileImageZoomValue");
  const save = byId("profileImageSave"), restore = byId("profileImageDefault"), reset = byId("profileImageReset");
  const message = byId("profileImageMessage"), close = byId("profileImageClose"), retry = byId("profileImageRetry");
  const header = byId("accountProfileImage"), defaultIcon = byId("accountDefaultAvatar");
  const nameInput = byId("profileDisplayName"), nameDefault = byId("profileNameDefault"), nameMessage = byId("profileNameMessage");
  const nameKey = "movie_log_display_name";
  const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "grapheme" }) : null;
  const nameLength = value => segmenter ? [...segmenter.segment(value)].length : [...value].length;
  const validName = value => typeof value === "string" && nameLength(value.trim()) >= 1 && nameLength(value.trim()) <= 20;
  const customName = user => validName(user?.user_metadata?.[nameKey]) ? user.user_metadata[nameKey].trim() : null;
  const googleName = user => [user?.user_metadata?.full_name, user?.user_metadata?.name]
    .find(value => typeof value === "string" && value.trim())?.trim() || "ユーザー";
  const displayName = user => customName(user) ?? googleName(user);
  let context = null, epoch = 0, readVersion = 0, profile = null, ready = false, busy = false;
  let editorVersion = 0, editorLoading = false, nameReady = false, nameBaseline = "", nameReset = false, defaultPending = false;
  let helperPromise, helper, source = null, crop = null, pointer = null, selection = 0, selectionAbort = null, avatarUrl = null;
  const stale = () => Object.assign(new Error("Profile session changed"), { stale: true });
  const current = ctx => Boolean(ctx && context === ctx);
  const check = ctx => { if (!current(ctx)) throw stale(); };
  const text = (value, error = false) => { message.textContent = value; message.dataset.error = String(error); };
  const ownedPath = (path, uid) => typeof path === "string" && path.startsWith(uid + "/") &&
    path.endsWith(".png") && uuid.test(path.slice(uid.length + 1, -4));
  const validProfile = (value, uid) => {
    if (!value || value.user_id !== uid || !(value.revision === null || uuid.test(value.revision)) ||
      !(value.object_path === null || (ownedPath(value.object_path, uid) && uuid.test(value.revision))))
      throw new Error("Invalid profile response");
    return { user_id: uid, object_path: value.object_path, revision: value.revision };
  };
  const loadHelper = () => helperPromise ||= import(new URL(dialog.dataset.processingUrl, document.baseURI).href)
    .then(module => (helper = module)).catch(() => { helperPromise = null; throw new Error("Image processor unavailable"); });

  function request(operation) {
    let timer;
    // A timeout releases the UI. A server write may still have completed;
    // callers therefore never delete an unconfirmed new upload.
    return Promise.race([Promise.resolve(operation), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Profile request timed out")), 20000);
    })]).finally(() => clearTimeout(timer));
  }
  function defaultAvatar() {
    header.hidden = true; header.removeAttribute("src"); defaultIcon.removeAttribute("hidden");
    if (avatarUrl) URL.revokeObjectURL(avatarUrl);
    avatarUrl = null;
  }
  async function renderAvatar(ctx, path, version) {
    if (!path) { if (current(ctx) && version === readVersion) defaultAvatar(); return; }
    const { data: blob, error } = await request(ctx.client.storage.from(bucket).download(path));
    check(ctx);
    if (version !== readVersion) return;
    if (error || !(blob instanceof Blob) || blob.size < 33 || blob.size > 2097152 || blob.type !== "image/png")
      throw new Error("Profile image unavailable");
    const bytes = new Uint8Array(await blob.slice(0, 24).arrayBuffer());
    if (![137,80,78,71,13,10,26,10].every((n, i) => bytes[i] === n) ||
      new DataView(bytes.buffer).getUint32(16) !== 512 || new DataView(bytes.buffer).getUint32(20) !== 512)
      throw new Error("Invalid profile image");
    let url = URL.createObjectURL(blob);
    const preview = new Image();
    try {
      preview.src = url; await request(preview.decode()); check(ctx);
      if (version !== readVersion) return;
      if (preview.naturalWidth !== 512 || preview.naturalHeight !== 512) throw new Error("Invalid profile size");
      defaultAvatar(); avatarUrl = url; header.src = url; url = null;
      header.hidden = false; defaultIcon.setAttribute("hidden", "");
    } finally { preview.removeAttribute("src"); if (url) URL.revokeObjectURL(url); }
  }
  function stopDrag() {
    const id = pointer?.id; pointer = null; frame.dataset.dragging = "false";
    if (id !== undefined && frame.hasPointerCapture(id)) frame.releasePointerCapture(id);
  }
  function clearCrop() {
    selection++; selectionAbort?.abort(); selectionAbort = null; stopDrag();
    image.hidden = true; image.removeAttribute("src"); source?.dispose(); source = crop = null;
    fileInput.value = ""; placeholder.hidden = false; zoom.value = "1"; zoomText.textContent = "1.00倍";
    frame.dataset.ready = "false"; showCurrentPreview(); controls();
  }
  function showCurrentPreview() {
    if (source) return;
    const photo = context && !defaultPending && !header.hidden && header.getAttribute("src");
    image.hidden = !photo; placeholder.hidden = Boolean(photo);
    placeholder.textContent = defaultPending ? "人物アイコン（保存後に反映）" : "人物アイコン";
    if (photo) {
      image.src = photo;
      Object.assign(image.style, { width: "100%", height: "100%", left: "0px", top: "0px" });
    } else image.removeAttribute("src");
  }
  function showName(user) {
    const value = displayName(user), toggle = byId("accountMenuToggle");
    byId("accountDisplayName").textContent = value;
    toggle.title = value; toggle.setAttribute("aria-label", `アカウントメニュー（${value}）`);
  }
  function resetNameDraft(user) {
    nameBaseline = displayName(user); nameInput.value = nameBaseline; nameReset = false;
    nameInput.removeAttribute("aria-invalid"); nameMessage.textContent = "";
  }
  function clearEditor() {
    editorVersion++; editorLoading = false; nameReady = false; nameReset = defaultPending = false; nameBaseline = "";
    nameInput.value = ""; nameInput.removeAttribute("aria-invalid"); nameMessage.textContent = "";
    clearCrop(); text("");
  }
  function changes() {
    if (!context || !dialog.open) return { name: false, image: false };
    return {
      name: nameReset ? (context.nameUser || context.user)?.user_metadata?.[nameKey] != null : nameInput.value.trim() !== nameBaseline,
      image: Boolean(source && crop) || Boolean(defaultPending && profile?.object_path),
    };
  }
  function controls() {
    const changed = changes(), locked = busy || editorLoading;
    fileInput.disabled = locked || !context;
    zoom.disabled = reset.disabled = locked || !crop;
    nameInput.disabled = locked || !nameReady;
    const nameUser = context?.nameUser || context?.user;
    nameDefault.disabled = locked || !nameReady || (nameUser?.user_metadata?.[nameKey] == null && nameInput.value.trim() === googleName(nameUser));
    save.disabled = locked || !context || (!changed.name && !changed.image) || (changed.name && !nameReady) || (changed.image && !ready);
    restore.disabled = locked || !ready || defaultPending || (!profile?.object_path && !crop);
    retry.disabled = locked; close.disabled = busy;
    save.textContent = busy ? "保存中…" : "変更を保存";
    retry.textContent = editorLoading ? "再読み込み中…" : "再読み込み";
    save.setAttribute("aria-busy", String(busy));
  }
  function editingHint() {
    if (busy || editorLoading || !dialog.open || message.dataset.error === "true") return;
    const changed = changes();
    text(changed.name || changed.image ? "編集内容はまだ保存されていません。「変更を保存」で反映します。" : "変更はありません。編集すると保存できます。");
  }
  function redraw() {
    if (!crop || !helper) return;
    const rect = helper.getCropRect(crop), scale = frame.clientWidth / rect.size;
    Object.assign(image.style, { width: `${crop.width * scale}px`, height: `${crop.height * scale}px`, left: `${-rect.x * scale}px`, top: `${-rect.y * scale}px` });
    zoom.value = String(crop.zoom); zoomText.textContent = `${crop.zoom.toFixed(2)}倍`;
    zoom.setAttribute("aria-valuetext", zoomText.textContent);
  }
  async function fetchProfile(ctx) {
    const { data, error } = await request(ctx.client.schema("public").from(table)
      .select("user_id,object_path,revision").eq("user_id", ctx.uid).maybeSingle());
    check(ctx);
    if (error) throw new Error("Profile settings unavailable");
    return data ? validProfile(data, ctx.uid) : null;
  }
  async function refresh(ctx = context) {
    if (!ctx) return;
    const version = ++readVersion;
    try {
      const data = await fetchProfile(ctx); check(ctx);
      if (version !== readVersion) return;
      profile = data; ready = true; controls();
      if (dialog.open) void cleanup(ctx);
      let displayed = true;
      try { await renderAvatar(ctx, profile?.object_path, version); }
      catch (error) { if (error.stale) return; if (current(ctx) && version === readVersion) defaultAvatar(); displayed = false; }
      if (current(ctx)) showCurrentPreview();
      return { loaded: true, displayed };
    } catch (error) {
      if (!current(ctx) || error.stale || version !== readVersion) return;
      ready = false; controls();
      return { loaded: false, displayed: false };
    }
  }
  async function refreshName(ctx, ticket = null) {
    const version = ++ctx.nameReadVersion;
    try {
      const { data, error } = await request(ctx.client.auth.getUser()); check(ctx);
      if (version !== ctx.nameReadVersion) return;
      if (error || data?.user?.id !== ctx.uid) throw new Error("Profile name unavailable");
      ctx.nameUser = data.user; showName(data.user);
      if (ticket === editorVersion && dialog.open) { nameReady = true; resetNameDraft(data.user); }
      return true;
    } catch (_) {
      if (!current(ctx) || version !== ctx.nameReadVersion || ticket !== editorVersion || !dialog.open) return;
      nameReady = false; nameMessage.textContent = "表示名を読み込めませんでした。「再読み込み」で現在の設定を確認してください。";
      return false;
    } finally { if (current(ctx) && ticket === editorVersion) controls(); }
  }
  async function reloadEditor(isRetry = false) {
    const ctx = context;
    if (!ctx || busy || editorLoading) return;
    const ticket = ++editorVersion;
    editorLoading = true; nameReady = ready = false; defaultPending = false; clearCrop(); resetNameDraft(ctx.nameUser || ctx.user);
    nameMessage.textContent = "表示名を読み込んでいます…";
    text(isRetry ? "保存済みのプロフィールを再読み込みしています…" : "設定を読み込んでいます…"); controls();
    try {
      const [imageResult, nameLoaded] = await Promise.all([refresh(ctx), refreshName(ctx, ticket)]);
      if (!current(ctx) || ticket !== editorVersion || !dialog.open) return;
      const imageLoaded = imageResult?.loaded && imageResult.displayed;
      if (nameLoaded && imageLoaded) {
        text((isRetry ? "保存済みのプロフィールを再読み込みしました。" : "保存済みのプロフィールを読み込みました。") + "変更はありません。編集すると保存できます。");
      } else {
        const imageStatus = !imageResult?.loaded ? "画像：設定を読み込めませんでした。" : !imageResult.displayed ? "画像：設定は読み込みましたが、画像を表示できませんでした。" : "画像：読み込みました。";
        text((nameLoaded ? "表示名：読み込みました。" : "表示名：読み込めませんでした。") + " " + imageStatus + " 通信環境を確認して「再読み込み」をお試しください。キャンセルで閉じることもできます。", true);
      }
    } catch (_) {
      if (current(ctx) && ticket === editorVersion && dialog.open) text("再読み込みできませんでした。通信環境を確認して「再読み込み」をお試しください。", true);
    } finally {
      if (current(ctx) && ticket === editorVersion) { editorLoading = false; controls(); }
    }
  }
  async function verifyUser(ctx) {
    check(ctx);
    const { data, error } = await request(ctx.client.auth.getUser()); check(ctx);
    if (error || data?.user?.id !== ctx.uid) throw new Error("Profile user verification failed");
  }
  async function cleanup(ctx) {
    if (!current(ctx)) return;
    try {
      await request(ctx.client.functions.invoke("profile-image", { headers: { "x-profile-action": "cleanup" } }));
    } catch (_) { /* The server retains its retry queue if cleanup is unavailable. */ }
  }
  async function commit(ctx, blob, expected, toDefault) {
    await verifyUser(ctx);
    const { data, error } = await request(ctx.client.functions.invoke("profile-image", {
      headers: { ...(blob ? { "Content-Type": "image/png" } : {}), "x-profile-action": toDefault ? "default" : "save", "x-profile-revision": expected ?? "none" },
      ...(blob ? { body: blob } : {}),
    }));
    check(ctx);
    if (error) throw new Error("Profile update could not be confirmed");
    if (data?.status === "conflict") {
      await refresh(ctx);
      throw new Error("Profile conflict");
    }
    if (data?.status !== "saved") throw new Error("Invalid update response");
    const saved = validProfile(data.profile, ctx.uid);
    if ((toDefault ? saved.object_path !== null : !ownedPath(saved.object_path, ctx.uid)) || !uuid.test(saved.revision))
      throw new Error("Invalid saved profile");
    profile = saved; ready = true;
    const version = ++readVersion;
    let displayed = true;
    try { await renderAvatar(ctx, saved.object_path, version); } catch (error) { if (!current(ctx)) throw stale(); defaultAvatar(); displayed = false; }
    return displayed;
  }
  async function changeImage() {
    const ctx = context;
    if (!ctx || busy || editorLoading || !dialog.open) return;
    const changed = changes(), toDefault = defaultPending;
    if (!changed.name && !changed.image) { text("変更はありません。"); return; }
    if (changed.name && !nameReset && !validName(nameInput.value)) {
      nameInput.setAttribute("aria-invalid", "true");
      nameMessage.textContent = "表示名は、前後の空白を除いて1〜20文字で入力してください。";
      nameInput.focus(); return;
    }
    if ((changed.name && !nameReady) || (changed.image && !ready)) return;
    const targetName = nameReset ? null : nameInput.value.trim();
    busy = true; controls(); stopDrag();
    text("変更を保存しています…");
    const expected = profile?.revision ?? null;
    try {
      let blob = null;
      if (changed.image && !toDefault) {
        const processed = await request(helper.cropProfileImage(source, { ...crop })); check(ctx);
        blob = processed.blob;
      }
      let failed = false;
      const results = [];
      if (changed.name) {
        try {
          ctx.nameReadVersion++;
          await verifyUser(ctx);
          // The writer binds this request to the verified user's token and never
          // mutates the shared Auth session on a late response/account switch.
          const { data, error } = await request(ctx.updateName(ctx.uid, targetName, ctx.abort.signal)); check(ctx);
          if (error || data?.user?.id !== ctx.uid || (targetName === null
            ? data.user.user_metadata?.[nameKey] != null : customName(data.user) !== targetName))
            throw new Error("Profile name update could not be confirmed");
          ctx.nameReadVersion++; ctx.nameUser = data.user; resetNameDraft(data.user); nameReady = true; showName(data.user);
          results.push(targetName === null ? "表示名をGoogleの名前に戻しました。" : "表示名を保存しました。");
        } catch (error) {
          if (!current(ctx) || error.stale) return;
          failed = true; nameReady = false;
          nameMessage.textContent = "表示名の保存を確認できません。「再読み込み」で保存済みの名前を確認してください。";
          results.push("表示名の保存を確認できませんでした。");
        }
      } else results.push("表示名：変更なし。");
      if (changed.image) {
        try {
          const displayed = await commit(ctx, blob, expected, toDefault); check(ctx);
          defaultPending = false; clearCrop();
          results.push(toDefault ? "デフォルトの人物アイコンに戻しました。" : displayed ? "プロフィール画像を保存しました。" : "プロフィール画像を保存しましたが、表示できません。再読み込みしてください。");
        } catch (error) {
          if (!current(ctx) || error.stale) return;
          failed = true; ready = false;
          results.push("画像の保存を確認できませんでした。");
        }
      } else results.push("画像：変更なし。");
      check(ctx);
      if (failed) {
        text(results.join(" ") + " 「再読み込み」で現在の保存状態を確認し、保存されていない項目をもう一度編集してください。", true);
      } else dialog.close();
    } catch (error) {
      if (current(ctx) && !error.stale) text("画像を準備できなかったため、変更を保存していません。画像を選び直してお試しください。", true);
    } finally { if (current(ctx)) { busy = false; controls(); } }
  }
  byId("profileImageChange").addEventListener("click", () => {
    if (!context) return;
    dialog.showModal(); reloadEditor();
  });
  close.addEventListener("click", () => { if (!busy) dialog.close(); });
  dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  dialog.addEventListener("close", clearEditor);
  retry.addEventListener("click", () => { void reloadEditor(true); });
  nameInput.addEventListener("input", () => {
    nameReset = false; nameInput.removeAttribute("aria-invalid"); nameMessage.textContent = ""; controls(); editingHint();
  });
  nameDefault.addEventListener("click", () => {
    if (busy || editorLoading || !nameReady) return;
    nameReset = true; nameInput.value = googleName(context?.nameUser || context?.user);
    nameInput.removeAttribute("aria-invalid"); nameMessage.textContent = changes().name ? "「変更を保存」でGoogleの名前に戻します。" : "Googleの名前を使用しています。"; controls(); editingHint();
  });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0], ctx = context;
    if (!file || !ctx || busy || editorLoading) return;
    defaultPending = false; clearCrop(); const ticket = selection; selectionAbort = new AbortController();
    let opened;
    try {
      text("画像を読み込んでいます…");
      const processor = await loadHelper(); check(ctx);
      if (ticket !== selection) return;
      opened = await processor.openProfileImage(file, { signal: selectionAbort.signal });
      if (!current(ctx) || ticket !== selection) { opened.dispose(); return; }
      image.src = opened.url; await image.decode();
      if (!current(ctx) || ticket !== selection) { opened.dispose(); return; }
      source = opened; crop = processor.createCrop(opened.width, opened.height);
      image.hidden = false; placeholder.hidden = true; frame.dataset.ready = "true"; redraw(); controls();
      text(ready ? "表示範囲を調整し、「変更を保存」を押してください。" : "画像を準備しました。設定を読み込めないため保存できません。「再読み込み」で設定を確認してください。", !ready);
    } catch (error) {
      opened?.dispose();
      if (current(ctx) && ticket === selection) {
        clearCrop(); text(helper && error instanceof helper.ProfileImageError ? error.message : "画像を読み込めませんでした。別の画像でお試しください。", true);
      }
    } finally { if (current(ctx) && ticket === selection) { fileInput.value = ""; selectionAbort = null; } }
  });
  zoom.addEventListener("input", () => { if (crop && !busy) { crop = helper.setCropZoom(crop, Number(zoom.value)); redraw(); } });
  reset.addEventListener("click", () => { if (crop && !busy) { stopDrag(); crop = helper.resetCrop(crop); redraw(); } });
  frame.addEventListener("pointerdown", event => {
    if (!crop || busy || pointer || !event.isPrimary || event.button !== 0) return;
    event.preventDefault(); pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    frame.setPointerCapture(event.pointerId); frame.dataset.dragging = "true";
  });
  frame.addEventListener("pointermove", event => {
    if (!crop || busy || pointer?.id !== event.pointerId) return;
    event.preventDefault(); crop = helper.panCrop(crop, (event.clientX-pointer.x)/frame.clientWidth, (event.clientY-pointer.y)/frame.clientHeight);
    pointer.x = event.clientX; pointer.y = event.clientY; redraw();
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
    frame.addEventListener(type, event => { if (pointer?.id === event.pointerId) stopDrag(); });
  frame.addEventListener("keydown", event => {
    const step = event.shiftKey ? 0.1 : 0.02, moves = { ArrowLeft: [-step,0], ArrowRight: [step,0], ArrowUp: [0,-step], ArrowDown: [0,step] };
    if (!crop || busy || !Object.hasOwn(moves,event.key)) return;
    event.preventDefault(); crop = helper.panCrop(crop,...moves[event.key]); redraw();
  });
  new ResizeObserver(redraw).observe(frame);
  header.addEventListener("error", () => { if (!header.hidden) defaultAvatar(); });
  save.addEventListener("click", () => { void changeImage(); });
  restore.addEventListener("click", () => {
    if (busy || editorLoading || !ready) return;
    defaultPending = true; clearCrop();
    if (changes().image) text("「変更を保存」でデフォルトの人物アイコンに戻します。"); else editingHint();
    controls();
  });
  window.addEventListener("blur", stopDrag);
  window.addEventListener("pagehide", () => { if (dialog.open) dialog.close(); clearEditor(); defaultAvatar(); });
  window.addEventListener("pageshow", event => { if (event.persisted && context) { showName(context.nameUser || context.user); void refresh(); void refreshName(context); } });
  window.MovieLogProfile = Object.freeze({
    displayName: user => displayName(context && context.uid === user?.id && context.nameUser ? context.nameUser : user),
    setSession(session, client, updateName, event) {
      const uid = session?.user?.id;
      if (context && context.uid === uid && context.client === client) {
        context.user = session.user;
        if (event === "USER_UPDATED") {
          context.nameReadVersion++; context.nameUser = session.user;
        } else if (context.nameUser) {
          // Preserve our confirmed dedicated field across cached notifications,
          // while still accepting current Google names and unrelated metadata.
          context.nameUser = { ...session.user, user_metadata: { ...session.user.user_metadata,
            [nameKey]: context.nameUser.user_metadata?.[nameKey] ?? null } };
        }
        showName(context.nameUser || session.user); return;
      }
      context?.abort.abort();
      epoch++; readVersion++; context = null; profile = null; ready = busy = false;
      clearEditor(); defaultAvatar(); showName(null); if (dialog.open) dialog.close();
      if (typeof uid === "string" && uuid.test(uid) && client) {
        const ctx = context = { uid, client, epoch, user: session.user, updateName, abort: new AbortController(), nameReadVersion: 0 };
        showName(session.user);
        // Never call Auth/Storage APIs while the Auth callback holds its lock.
        setTimeout(() => { if (current(ctx)) { void refresh(ctx); void refreshName(ctx); } }, 0);
      }
      controls();
    },
  });
  controls();
})();
