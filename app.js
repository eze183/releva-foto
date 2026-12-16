const LENS_STORAGE_KEY = "releva-foto-lens-device";
const state = {
  photos: [], folders: [], activeFolderId: null, search: "",
  activePhoto: null, editorPhoto: null,
  tool: null, color: "#ec3013", annotations: [], selectedAnnotationId: null, drawing: false,
  cameraStream: null, facingMode: "environment", cameraZoom: 1, pendingShots: 0, torchOn: false,
  captureFolderId: null, burst: [],
  rearDeviceId: localStorage.getItem(LENS_STORAGE_KEY) || null, rearCameras: [],
  folderSelection: new Set(), folderSelectMode: false,
  photoSelection: new Set(), photoSelectMode: false, photoMoveMode: null,
  pendingParentId: null, actionsFolderId: null, afterFolderPick: null,
  lastBackup: null,
};
const $ = (selector) => document.querySelector(selector);
const views = ["galleryView", "folderView", "editorView", "detailView"];
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
// Todo nombre de carpeta o de foto lo escribe el usuario y termina interpolado en
// HTML (y en atributos) — sin esto, una comilla o un & rompe la grilla entera.
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ESCAPES[char]);

function showError(message) {
  $("#alertMessage").textContent = message;
  if (!$("#alertDialog").open) $("#alertDialog").showModal();
}
// Diálogos propios en vez de confirm()/prompt() del navegador: en la app instalada
// los nativos se ven fuera de lugar, el de texto es chico y no respeta el estilo del
// resto. Ambos devuelven una promesa; cerrar con atrás o Cancelar cuenta como "no".
function askConfirm(title, message, okLabel = "Aceptar", danger = false) {
  return new Promise((resolve) => {
    const dialog = $("#confirmDialog");
    $("#confirmTitle").textContent = title;
    $("#confirmMessage").textContent = message;
    const ok = $("#confirmOk");
    ok.textContent = okLabel;
    ok.classList.toggle("danger", danger);
    let result = false;
    ok.onclick = () => { result = true; dialog.close(); };
    dialog.addEventListener("close", () => resolve(result), { once: true });
    dialog.showModal();
  });
}
function askText(title, { value = "", placeholder = "", okLabel = "Aceptar", hint = "" } = {}) {
  return new Promise((resolve) => {
    const dialog = $("#textDialog");
    const input = $("#textDialogInput");
    $("#textDialogTitle").textContent = title;
    $("#textDialogHint").textContent = hint;
    $("#textDialogHint").hidden = !hint;
    input.value = value;
    input.placeholder = placeholder;
    $("#textDialogOk").textContent = okLabel;
    let result = null;
    const accept = () => { result = input.value.trim() || null; dialog.close(); };
    $("#textDialogOk").onclick = accept;
    input.onkeydown = (event) => { if (event.key === "Enter") { event.preventDefault(); accept(); } };
    dialog.addEventListener("close", () => resolve(result), { once: true });
    dialog.showModal();
    setTimeout(() => { input.focus(); input.select(); }, 50);
  });
}
let toastTimer = null;
// action: { label, run } agrega un botón al aviso (ej. "Deshacer") y lo deja más tiempo.
function toast(message, sticky, action) {
  const node = $("#toast");
  node.textContent = message;
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "toast-action";
    button.textContent = action.label;
    button.onclick = () => { node.hidden = true; clearTimeout(toastTimer); action.run(); };
    node.append(button);
  }
  node.hidden = false;
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => { node.hidden = true; }, action ? UNDO_MS : 2200);
}
// Borrar fotos con "Deshacer" en vez de pedir confirmación: se sacan de la vista en el
// momento y se borran de verdad recién cuando vence el aviso. Si la app pasa a segundo
// plano antes, se borran ahí mismo (si no, reaparecerían al volver a abrirla).
const UNDO_MS = 6000;
const pendingPhotoDeletes = new Set();
function deletePhotosWithUndo(ids) {
  const removed = state.photos.filter((photo) => ids.includes(photo.id));
  if (!removed.length) return;
  state.photos = state.photos.filter((photo) => !ids.includes(photo.id));
  const pending = { removed, timer: null };
  const commit = async () => {
    if (!pendingPhotoDeletes.delete(pending)) return;
    clearTimeout(pending.timer);
    for (const photo of removed) {
      try { await idbDeletePhoto(photo.id); releaseUrl(photo.id); }
      catch (error) { console.error(error); showError("No se pudo eliminar alguna foto."); }
    }
    renderStorageInfo();
  };
  pending.commit = commit;
  pending.timer = setTimeout(commit, UNDO_MS + 500);
  pendingPhotoDeletes.add(pending);
  const n = removed.length;
  toast(`${n} ${n === 1 ? "foto eliminada" : "fotos eliminadas"}`, false, {
    label: "Deshacer",
    run: () => {
      if (!pendingPhotoDeletes.delete(pending)) return;
      clearTimeout(pending.timer);
      state.photos.push(...removed);
      if ($("#detailView").classList.contains("active")) return;
      refreshCurrentList();
      toast(n === 1 ? "Foto recuperada" : "Fotos recuperadas");
    },
  });
}
function flushPendingDeletes() { return Promise.all([...pendingPhotoDeletes].map((pending) => pending.commit())); }
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushPendingDeletes(); });

// --- IndexedDB: fotos como Blob (no base64) y lista de carpetas en "meta". ---
const DB_NAME = "releva-foto";
let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("photos")) db.createObjectStore("photos", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}
async function idbTx(storeName, mode, run) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const request = run(store);
    tx.oncomplete = () => resolve(request instanceof IDBRequest ? request.result : request);
    tx.onerror = () => reject(tx.error || new Error("Error de almacenamiento"));
    // Sin espacio, el navegador aborta la transacción (QuotaExceededError) y no
    // siempre dispara "error": sin esto la promesa quedaba colgada para siempre y el
    // disparador de la cámara dejaba de responder sin mostrar ningún mensaje.
    tx.onabort = () => reject(tx.error || new Error("Transacción abortada"));
  });
}
function idbGetAllPhotos() { return idbTx("photos", "readonly", (store) => store.getAll()); }
function idbPutPhoto(photo) { return idbTx("photos", "readwrite", (store) => store.put(photo)); }
function idbDeletePhoto(id) { return idbTx("photos", "readwrite", (store) => store.delete(id)); }
async function idbGetFolders() {
  const record = await idbTx("meta", "readonly", (store) => store.get("folders"));
  return record ? record.value : null;
}
async function idbGetMeta(key) { const record = await idbTx("meta", "readonly", (store) => store.get(key)); return record ? record.value : null; }
function idbSetMeta(key, value) { return idbTx("meta", "readwrite", (store) => store.put({ key, value })); }
function idbSetFolders(list) { return idbTx("meta", "readwrite", (store) => store.put({ key: "folders", value: list })); }
function saveFolders() { return idbSetFolders(state.folders).catch((error) => { console.error(error); showError("No se pudieron guardar los cambios de carpetas."); }); }

async function migrateFromLocalStorage() {
  const raw = localStorage.getItem("releva-fotos");
  if (!raw) return;
  try {
    const data = JSON.parse(raw);
    for (const photo of data.photos || []) {
      const blob = await (await fetch(photo.image)).blob();
      await idbPutPhoto({ id: photo.id, name: photo.name, folder: photo.folder, note: photo.note, createdAt: photo.createdAt, blob });
    }
    const folderNames = data.folders && data.folders.length ? data.folders : ["General"];
    await idbSetFolders(folderNames.map((name) => ({ name, parent: null })));
    localStorage.removeItem("releva-fotos");
  } catch (error) {
    console.warn("No se pudo migrar el almacenamiento anterior:", error);
  }
}

// --- Migración a carpetas con id propio ---
// Antes la clave primaria de una carpeta era su nombre, así que "Vivienda 1" sólo
// podía existir una vez en toda la app y renombrar obligaba a reescribir cada foto.
// Ahora cada carpeta tiene un id estable y las fotos guardan `folderId`.
function newId() { return crypto.randomUUID ? crypto.randomUUID() : `f${Date.now()}${Math.random().toString(16).slice(2)}`; }
function migrateFolderShape(stored) {
  if (!stored || !stored.length) return { folders: [], nameToId: null, changed: false };
  if (stored[0] && stored[0].id) return { folders: stored, nameToId: null, changed: false };
  const legacy = typeof stored[0] === "string" ? stored.map((name) => ({ name, parent: null })) : stored;
  const nameToId = {};
  const folders = legacy.map((folder) => {
    const id = newId();
    nameToId[folder.name] = id;
    return { id, name: folder.name, parentId: null, _legacyParent: folder.parent };
  });
  folders.forEach((folder) => {
    folder.parentId = folder._legacyParent ? nameToId[folder._legacyParent] || null : null;
    delete folder._legacyParent;
  });
  return { folders, nameToId, changed: true };
}
async function migratePhotoFolders(nameToId) {
  for (const photo of state.photos) {
    if (photo.folderId) continue;
    photo.folderId = nameToId[photo.folder] || null;
    delete photo.folder;
    await idbPutPhoto(photo);
  }
}
// Red de seguridad: una foto que quedó apuntando a una carpeta inexistente (dato
// viejo, migración a medias) no puede volverse invisible. No hay carpeta por defecto,
// así que se crea una de rescate sólo si de verdad hace falta.
async function rescueOrphanPhotos() {
  const known = new Set(state.folders.map((folder) => folder.id));
  const orphans = state.photos.filter((photo) => !known.has(photo.folderId));
  if (!orphans.length) return;
  const folder = { id: newId(), name: "Fotos sueltas", parentId: null };
  state.folders.push(folder);
  await idbSetFolders(state.folders);
  for (const photo of orphans) { photo.folderId = folder.id; await idbPutPhoto(photo); }
}
// Las fotos viejas no tienen número de secuencia; se los asigno por orden de
// creación dentro de cada carpeta para que los nombres nuevos sigan contando bien.
async function backfillSequences() {
  const byFolder = new Map();
  for (const photo of state.photos) {
    if (!byFolder.has(photo.folderId)) byFolder.set(photo.folderId, []);
    byFolder.get(photo.folderId).push(photo);
  }
  for (const list of byFolder.values()) {
    list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    let next = 1;
    for (const photo of list) {
      if (typeof photo.seq === "number") { next = Math.max(next, photo.seq + 1); continue; }
      photo.seq = next++;
      await idbPutPhoto(photo);
    }
  }
}

const objectUrls = new Map();
const thumbUrls = new Map();
function urlFor(photo) {
  if (!objectUrls.has(photo.id)) objectUrls.set(photo.id, URL.createObjectURL(photo.blob));
  return objectUrls.get(photo.id);
}
// Las grillas usan una miniatura chica guardada aparte: decodificar decenas de fotos
// de 2560 px solo para mostrarlas a 180 px hacía lento el scroll y, en teléfonos de
// gama media, Chrome podía recargar la página por memoria. Si una foto todavía no
// tiene miniatura (vieja o restaurada) se usa la completa hasta que se genere.
function thumbFor(photo) {
  if (!photo.thumb) return urlFor(photo);
  if (!thumbUrls.has(photo.id)) thumbUrls.set(photo.id, URL.createObjectURL(photo.thumb));
  return thumbUrls.get(photo.id);
}
function releaseUrl(id) {
  if (objectUrls.has(id)) { URL.revokeObjectURL(objectUrls.get(id)); objectUrls.delete(id); }
  if (thumbUrls.has(id)) { URL.revokeObjectURL(thumbUrls.get(id)); thumbUrls.delete(id); }
}
const THUMB_SHORT_SIDE = 420;
async function thumbFromSource(source, width, height) {
  const ratio = Math.min(1, THUMB_SHORT_SIDE / Math.min(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
}
async function makeThumb(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    const thumb = await thumbFromSource(bitmap, bitmap.width, bitmap.height);
    bitmap.close();
    return thumb;
  } catch (error) {
    console.warn("No se pudo generar la miniatura:", error);
    return null;
  }
}
// Fotos anteriores a las miniaturas (o restauradas de una copia): se generan de a una
// en segundo plano, sin bloquear la app, y la lista se refresca al final.
async function backfillThumbs() {
  const missing = state.photos.filter((photo) => !photo.thumb);
  if (!missing.length) return;
  for (const photo of missing) {
    if (!state.photos.includes(photo)) continue;
    const thumb = await makeThumb(photo.blob);
    if (!thumb) continue;
    photo.thumb = thumb;
    try { await idbPutPhoto(photo); } catch (error) { console.warn(error); return; }
  }
  if (!document.querySelector("dialog[open]") && !state.folderSelectMode && !state.photoSelectMode) refreshCurrentList();
}

async function loadAll() {
  try {
    await migrateFromLocalStorage();
    state.photos = await idbGetAllPhotos();
    const stored = await idbGetFolders();
    const { folders, nameToId, changed } = migrateFolderShape(stored);
    state.folders = folders;
    if (changed) await idbSetFolders(state.folders);
    if (nameToId) await migratePhotoFolders(nameToId);
    await rescueOrphanPhotos();
    await backfillSequences();
    state.photos.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || bySequence(a, b));
    state.lastBackup = await idbGetMeta("lastBackup");
  } catch (error) {
    console.error(error);
    showError("No se pudo abrir el almacenamiento local. Los registros previos podrían no cargar.");
  }
}

function folderById(id) { return state.folders.find((folder) => folder.id === id) || null; }
function childFolders(parentId) { return state.folders.filter((folder) => folder.parentId === parentId); }
function descendantIds(id) { const direct = childFolders(id).map((folder) => folder.id); return direct.concat(direct.flatMap((childId) => descendantIds(childId))); }
// IndexedDB devuelve las fotos ordenadas por id, y el id es aleatorio: sin ordenar,
// al reabrir la app la grilla (y la exportación) quedaba mezclada. El orden es el de
// la numeración de la carpeta.
function bySequence(a, b) { return (a.seq || 0) - (b.seq || 0) || String(a.createdAt).localeCompare(String(b.createdAt)); }
function photosIn(folderId) { return state.photos.filter((photo) => photo.folderId === folderId).sort(bySequence); }
function countPhotosRecursive(id) { const ids = new Set([id, ...descendantIds(id)]); return state.photos.filter((photo) => ids.has(photo.folderId)).length; }
function folderPath(id) {
  const names = [];
  let current = folderById(id);
  const guard = new Set();
  while (current && !guard.has(current.id)) { guard.add(current.id); names.unshift(current.name); current = current.parentId ? folderById(current.parentId) : null; }
  return names;
}
function orderedFolders() {
  const result = [];
  function walk(parentId, depth) {
    childFolders(parentId).forEach((folder) => { result.push({ folder, depth }); walk(folder.id, depth + 1); });
  }
  walk(null, 0);
  return result;
}
function indent(depth) { return "　".repeat(depth); }
function nextSeqFor(folderId) { return photosIn(folderId).reduce((max, photo) => Math.max(max, photo.seq || 0), 0) + 1; }
function autoName(folder, seq) { return `${folder.name} - ${String(seq).padStart(3, "0")}`; }

function showView(id) {
  views.forEach((view) => $("#" + view).classList.toggle("active", view === id));
  const navAction = id === "galleryView" || id === "folderView" ? "gallery" : null;
  document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.action === navAction));
}
function formatDate(date) { return new Intl.DateTimeFormat("es-AR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(date)); }

// Una nota que no se ve desde la grilla no sirve de nada: hay que poder barrer una
// carpeta de un vistazo y saber cuál foto tiene algo escrito.
const NOTE_ICON = `<svg class="note-flag" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>`;
function folderCardHTML(folder) {
  const count = countPhotosRecursive(folder.id);
  const subCount = childFolders(folder.id).length;
  const selected = state.folderSelection.has(folder.id) ? " selected" : "";
  const meta = `${count} ${count === 1 ? "foto" : "fotos"}${subCount ? ` · ${subCount} ${subCount === 1 ? "subcarpeta" : "subcarpetas"}` : ""}`;
  const note = folder.note ? `<small class="card-note">${NOTE_ICON}${esc(folder.note)}</small>` : "";
  return `<div class="folder-card${selected}">
    <button type="button" class="folder-open" data-folder="${esc(folder.id)}">
      <div><strong>${esc(folder.name)}</strong><small>${meta}</small>${note}</div>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
    </button>
    <button type="button" class="folder-menu" data-folder-menu="${esc(folder.id)}" aria-label="Opciones de ${esc(folder.name)}">⋮</button>
  </div>`;
}
function photoCardHTML(photo, subtitle) {
  const selected = state.photoSelection.has(photo.id) ? " selected" : "";
  const flag = photo.note ? `<span class="photo-note-flag" aria-label="Con nota">${NOTE_ICON}</span>` : "";
  const caption = photo.note ? `<small class="card-note">${esc(photo.note)}</small>` : subtitle ? `<small>${esc(subtitle)}</small>` : "";
  return `<button class="photo-card${selected}" data-id="${esc(photo.id)}"><img src="${thumbFor(photo)}" alt="${esc(photo.name)}" loading="lazy">${flag}<div><strong>${esc(photo.name)}</strong>${caption}</div></button>`;
}

function renderHome() {
  renderStorageInfo();
  renderBackupStatus();
  $("#photoCount").textContent = `${state.photos.length} ${state.photos.length === 1 ? "foto" : "fotos"}`;
  const query = state.search.trim().toLowerCase();
  $("#homeBrowse").hidden = !!query;
  $("#searchResults").hidden = !query;
  if (query) { renderSearchResults(query); return; }
  const roots = childFolders(null);
  $("#homeEmptyState").hidden = roots.length > 0;
  $("#folderGrid").innerHTML = roots.map(folderCardHTML).join("");
}
function renderSearchResults(query) {
  const folders = state.folders.filter((folder) => `${folder.name} ${folder.note || ""}`.toLowerCase().includes(query));
  const photos = state.photos.filter((photo) => `${photo.name} ${photo.note || ""}`.toLowerCase().includes(query)).slice().reverse();
  const parts = [];
  if (folders.length) parts.push(`<p class="results-label">Carpetas</p><div class="folder-grid">${folders.map(folderCardHTML).join("")}</div>`);
  if (photos.length) parts.push(`<p class="results-label">Fotos</p><div class="photo-grid">${photos.map((photo) => photoCardHTML(photo, folderPath(photo.folderId).join(" / "))).join("")}</div>`);
  $("#searchResults").innerHTML = parts.join("") || `<p class="results-empty">Nada coincide con "${esc(query)}".</p>`;
}

function showFolderView() {
  const folder = folderById(state.activeFolderId);
  if (!folder) { goHome(); return; }
  const subfolders = childFolders(folder.id);
  const photos = photosIn(folder.id).slice().reverse();
  const path = folderPath(folder.id).slice(0, -1);
  $("#folderViewPath").textContent = path.length ? path.join(" / ").toUpperCase() : "CARPETA";
  $("#folderViewTitle").textContent = folder.name;
  $("#folderNoteText").textContent = folder.note || "Agregar una nota a esta carpeta";
  $("#folderNoteCard").classList.toggle("empty", !folder.note);
  $("#subfolderGrid").innerHTML = subfolders.map(folderCardHTML).join("");
  $("#subfolderGrid").hidden = subfolders.length === 0;
  $("#photoGrid").innerHTML = photos.map((photo) => photoCardHTML(photo)).join("");
  $("#emptyState").hidden = photos.length > 0 || subfolders.length > 0;
  showView("folderView");
  ensureFolderLayer();
}
// "Registros" en la barra inferior puede tocarse desde varios niveles de profundidad
// a la vez (carpetas anidadas, marcando una foto) — hay que volver directo al inicio,
// no de a un nivel. history.go(-N) consume todas esas entradas en un solo salto (un
// único evento popstate al llegar), así que se resincroniza antes de que ese evento
// llegue en vez de dejar que dispare closeTopLayer() paso a paso.
function goHome() {
  state.activeFolderId = null;
  // history.go(-N) también consume la capa del modo selección si estaba activo, así
  // que se limpia su estado acá en vez de dejar la barra colgada sobre el inicio.
  state.folderSelection.clear(); state.folderSelectMode = false;
  state.photoSelection.clear(); state.photoSelectMode = false;
  renderFolderSelectBar(); renderPhotoSelectBar();
  if (backDepth > 0) { suppressNextPop = true; history.go(-backDepth); backDepth = 0; }
  renderHome();
  showView("galleryView");
}
function refreshCurrentList() {
  if ($("#folderView").classList.contains("active")) showFolderView();
  else renderHome();
}
function backToFolderOrHome() { if (state.activeFolderId) showFolderView(); else goHome(); }
function goUpFromFolder() {
  const folder = folderById(state.activeFolderId);
  const parentId = folder ? folder.parentId : null;
  if (parentId) { state.activeFolderId = parentId; showFolderView(); } else goHome();
}

// --- Cámara dentro de la app (getUserMedia): evita el cambio de app que en Android
// hace que el sistema mate la página y se pierda la foto. Cae al input nativo si falla.
// Modo ráfaga: cada disparo guarda la foto directo y la cámara queda abierta. ---
async function openCameraFor(folderId, { reopen = false } = {}) {
  const folder = folderById(folderId);
  if (!folder) { showError("Elegí una carpeta antes de sacar fotos."); return; }
  state.captureFolderId = folder.id;
  state.burst = [];
  renderBurst();
  $("#cameraFolderName").textContent = folder.name;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { $("#cameraInput").click(); return; }
  try {
    const stream = await requestCameraStream();
    state.cameraStream = stream;
    state.cameraZoom = 1;
    $("#cameraStream").srcObject = stream;
    $("#cameraOverlay").hidden = false;
    // "reopen" es cerrar-y-volver-a-abrir por cambiar de cámara o de lente (mismo
    // nivel de navegación, no una pantalla nueva) — no debe empujar otra entrada al
    // historial, o el botón atrás del sistema necesitaría un toque extra por cada
    // cambio de lente antes de cerrar la cámara de verdad.
    if (!reopen) pushBackLayer();
    setupCameraZoom(stream);
    await refreshLensPicker();
  } catch (error) {
    console.error(error);
    $("#cameraInput").click();
  }
}
// El teléfono expone cada lente físico (normal, gran angular, teleobjetivo) como una
// cámara separada — no hay un control estándar de "zoom óptico" ni forma de pedir
// "el gran angular" por constraint. El deviceId elegido se guarda para la próxima vez;
// si ese lente ya no existe (se cambió de teléfono, o el navegador reordenó los ids),
// se cae de nuevo a facingMode sin romper la apertura de cámara.
async function requestCameraStream() {
  const base = { width: { ideal: 2560 }, height: { ideal: 1440 } };
  if (state.facingMode === "environment" && state.rearDeviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({ video: { ...base, deviceId: { exact: state.rearDeviceId } }, audio: false });
    } catch (error) {
      console.warn("No se pudo abrir el lente guardado, se usa el trasero por defecto.", error);
      state.rearDeviceId = null;
      localStorage.removeItem(LENS_STORAGE_KEY);
    }
  }
  return navigator.mediaDevices.getUserMedia({ video: { ...base, facingMode: state.facingMode }, audio: false });
}
// El botón de lente sólo aparece si el teléfono distingue sus cámaras traseras por
// etiqueta ("... facing back"). Sin esa distinción no hay forma confiable de separar
// gran angular de la cámara principal — mostrar un selector con nombres genéricos
// haría más daño que bien, así que en ese caso se prefiere no ofrecerlo.
async function refreshLensPicker() {
  const button = $("#cameraLens");
  if (state.facingMode !== "environment" || !navigator.mediaDevices.enumerateDevices) { button.hidden = true; return; }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const rear = devices.filter((d) => d.kind === "videoinput" && /back|rear|trasera/i.test(d.label) && !/front|user|frontal|selfie/i.test(d.label));
    state.rearCameras = rear;
    button.hidden = rear.length < 2;
  } catch (error) {
    console.error(error);
    state.rearCameras = [];
    button.hidden = true;
  }
}
function openLensPicker() {
  if (state.rearCameras.length < 2) return;
  $("#lensList").innerHTML = state.rearCameras
    .map((cam, i) => `<li><button type="button" data-lens="${esc(cam.deviceId)}"${cam.deviceId === state.rearDeviceId ? ' class="active"' : ""}>${esc(cam.label || `Lente ${i + 1}`)}</button></li>`)
    .join("");
  $("#lensDialog").showModal();
}
async function selectLens(deviceId) {
  $("#lensDialog").close();
  if (deviceId === state.rearDeviceId) return;
  state.rearDeviceId = deviceId;
  localStorage.setItem(LENS_STORAGE_KEY, deviceId);
  const folderId = state.captureFolderId;
  const burst = state.burst;
  closeCamera();
  await openCameraFor(folderId, { reopen: true });
  state.burst = burst;
  renderBurst();
}
function requestCapture() {
  if (state.activeFolderId) { openCameraFor(state.activeFolderId); return; }
  // Sin carpetas todavía no hay nada que elegir: se pide el nombre y se entra derecho
  // a la cámara, que es el flujo de un relevamiento nuevo.
  if (!state.folders.length) { state.afterFolderPick = (id) => openCameraFor(id); openFolderCreateDialog(null); return; }
  openFolderPickDialog((folderId) => openCameraFor(folderId));
}
// El listener se registra una sola vez (más abajo); acá sólo se actualiza qué
// track controlar. Si esto reatachara listeners en cada apertura de cámara, se
// acumularían y el zoom quedaría errático (bug real encontrado al probar
// "Cambiar cámara" dos veces seguidas).
const cameraZoomInfo = { track: null, hasHardwareZoom: false, minZ: 1, maxZ: 4 };
function setupCameraZoom(stream) {
  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  cameraZoomInfo.track = track;
  cameraZoomInfo.hasHardwareZoom = !!caps.zoom;
  cameraZoomInfo.minZ = cameraZoomInfo.hasHardwareZoom ? caps.zoom.min : 1;
  cameraZoomInfo.maxZ = cameraZoomInfo.hasHardwareZoom ? caps.zoom.max : 4;
  $("#cameraStream").style.transform = "scale(1)";
  // Linterna: entretechos, cielorrasos y sótanos suelen estar a oscuras. Solo aparece
  // si el lente abierto la soporta (en Chrome Android, la cámara trasera principal).
  state.torchOn = false;
  $("#cameraTorch").hidden = !caps.torch;
  $("#cameraTorch").classList.remove("active");
}
async function toggleTorch() {
  const track = cameraZoomInfo.track;
  if (!track) return;
  try {
    await track.applyConstraints({ advanced: [{ torch: !state.torchOn }] });
    state.torchOn = !state.torchOn;
    $("#cameraTorch").classList.toggle("active", state.torchOn);
    $("#cameraTorch").setAttribute("aria-pressed", String(state.torchOn));
  } catch (error) {
    console.error(error);
    toast("Este lente no permite usar la linterna");
  }
}
(function initCameraZoomGestures() {
  const video = $("#cameraStream");
  let lastDist = 0;
  video.addEventListener("touchstart", (e) => { if (e.touches.length === 2) { e.preventDefault(); lastDist = Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY); } }, { passive: false });
  video.addEventListener("touchmove", (e) => {
    if (e.touches.length !== 2 || !cameraZoomInfo.track) return;
    e.preventDefault();
    const dist = Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY);
    if (!lastDist) { lastDist = dist; return; }
    const scale = dist / lastDist;
    state.cameraZoom = Math.min(cameraZoomInfo.maxZ, Math.max(cameraZoomInfo.minZ, state.cameraZoom * scale));
    if (cameraZoomInfo.hasHardwareZoom) cameraZoomInfo.track.applyConstraints({ advanced: [{ zoom: state.cameraZoom }] });
    else video.style.transform = `scale(${state.cameraZoom})`;
    lastDist = dist;
  }, { passive: false });
})();
function closeCamera() {
  stopDictation(false);
  if (state.cameraStream) { state.cameraStream.getTracks().forEach((track) => track.stop()); state.cameraStream = null; }
  $("#cameraStream").srcObject = null;
  $("#cameraStream").style.transform = "scale(1)";
  $("#cameraOverlay").hidden = true;
}
function finishCamera() {
  const folderId = state.captureFolderId;
  closeCamera();
  if (folderId) { state.activeFolderId = folderId; showFolderView(); }
  state.burst = [];
}
async function savePhotoBlob(blob, folderId, thumb) {
  const folder = folderById(folderId);
  if (!folder) throw new Error("La carpeta destino ya no existe.");
  if (!thumb) thumb = await makeThumb(blob);
  const seq = nextSeqFor(folder.id);
  const photo = { id: newId(), blob, name: autoName(folder, seq), folderId: folder.id, note: "", createdAt: new Date().toISOString(), seq };
  if (thumb) photo.thumb = thumb;
  await idbPutPhoto(photo);
  state.photos.push(photo);
  return photo;
}
function renderBurst() {
  const strip = $("#cameraStrip");
  $("#cameraCounter").textContent = String(state.burst.length + state.pendingShots);
  strip.hidden = state.burst.length === 0;
  strip.innerHTML = state.burst.slice(-6).reverse().map((photo) => `<button type="button" class="burst-thumb" data-burst-id="${esc(photo.id)}" aria-label="Revisar ${esc(photo.name)}"><img src="${thumbFor(photo)}" alt="">${photo.note ? `<span class="burst-note">${NOTE_ICON}</span>` : ""}</button>`).join("");
}
// Una toma movida o repetida se descarta ahí mismo, sin salir de la cámara a buscarla.
async function discardBurstPhoto(id) {
  const photo = state.burst.find((item) => item.id === id);
  if (!photo) return;
  if (!(await askConfirm("Descartar toma", `¿Borrar "${photo.name}"?`, "Borrar", true))) return;
  try {
    await idbDeletePhoto(id);
    releaseUrl(id);
    state.photos = state.photos.filter((item) => item.id !== id);
    state.burst = state.burst.filter((item) => item.id !== id);
    renderBurst();
    toast("Toma descartada");
  } catch (error) {
    console.error(error);
    showError("No se pudo borrar la foto.");
  }
}
function flashCamera() {
  const flash = $("#cameraFlash");
  flash.classList.remove("on");
  void flash.offsetWidth;
  flash.classList.add("on");
}
// Ráfaga con cola: el cuadro se toma en el momento del toque (rápido) y la
// compresión + escritura en IndexedDB (lento) se encadenan una detrás de otra. Antes
// un toque mientras se guardaba la foto anterior se ignoraba en silencio y se
// perdían tomas sin darse cuenta. La cola es en serie para que la numeración no se
// pise, y tiene un tope para no llenar la memoria con cuadros sin comprimir.
const MAX_PENDING_SHOTS = 6;
let saveChain = Promise.resolve();
function capturePhoto() {
  if (state.pendingShots >= MAX_PENDING_SHOTS) { toast("Guardando fotos, esperá un segundo..."); return; }
  const video = $("#cameraStream");
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h) { showError("La cámara todavía no está lista. Probá de nuevo."); return; }
  // Cuando el sensor no expone zoom por hardware, el zoom es un transform CSS sobre
  // el <video>. Hay que recortar el frame igual, si no la foto sale sin acercar.
  const zoom = cameraZoomInfo.hasHardwareZoom ? 1 : Math.max(1, state.cameraZoom);
  const sw = w / zoom, sh = h / zoom, sx = (w - sw) / 2, sy = (h - sh) / 2;
  const shot = document.createElement("canvas");
  shot.width = Math.round(sw); shot.height = Math.round(sh);
  shot.getContext("2d").drawImage(video, sx, sy, sw, sh, 0, 0, shot.width, shot.height);
  flashCamera();
  const folderId = state.captureFolderId;
  const burst = state.burst;
  state.pendingShots++;
  renderBurst();
  saveChain = saveChain.then(async () => {
    try {
      const blob = await new Promise((resolve) => shot.toBlob(resolve, "image/jpeg", 0.92));
      if (!blob) throw new Error("sin blob");
      const thumb = await thumbFromSource(shot, shot.width, shot.height);
      const photo = await savePhotoBlob(blob, folderId, thumb);
      burst.push(photo);
    } catch (error) {
      console.error(error);
      showError("No se pudo guardar la foto. Verificá el espacio disponible en el navegador.");
    } finally {
      state.pendingShots--;
      renderBurst();
      // Si se tocó "Listo" con fotos todavía en cola, la carpeta ya se mostró sin
      // ellas: se refresca a medida que terminan de guardarse.
      if ($("#cameraOverlay").hidden) refreshCurrentList();
    }
  });
}
async function flipCamera() {
  state.facingMode = state.facingMode === "environment" ? "user" : "environment";
  const folderId = state.captureFolderId;
  const burst = state.burst;
  closeCamera();
  await openCameraFor(folderId, { reopen: true });
  state.burst = burst;
  renderBurst();
}
// Importar un lote de la galería: puede ser una foto o cincuenta, así que ordena por
// fecha de captura (para que la numeración quede cronológica), descarta lo que no sea
// imagen y muestra progreso — sin eso, elegir 40 fotos parece que no hace nada.
async function importFiles(files, targetId) {
  const folderId = targetId || state.activeFolderId;
  if (!folderById(folderId)) { showError("Entrá a una carpeta antes de importar fotos."); return; }
  const images = [...files]
    .filter((file) => (file.type || "").startsWith("image/"))
    .sort((a, b) => (a.lastModified || 0) - (b.lastModified || 0) || a.name.localeCompare(b.name));
  const skipped = files.length - images.length;
  if (!images.length) { showError("No se seleccionó ninguna imagen."); return; }
  const button = $("#importButton");
  button.disabled = true;
  let saved = 0;
  try {
    for (const file of images) {
      toast(`Importando ${saved + 1} de ${images.length}...`, true);
      try { await savePhotoBlob(file, folderId); saved++; }
      catch (error) { console.error(error); }
      await new Promise((resolve) => setTimeout(resolve, 0)); // deja pintar el progreso
    }
  } finally {
    button.disabled = false;
  }
  refreshCurrentList();
  if (!saved) { showError("No se pudo importar ninguna foto. Verificá el espacio disponible en el navegador."); return; }
  const notes = [images.length - saved ? `${images.length - saved} fallaron` : "", skipped ? `${skipped} no eran imágenes` : ""].filter(Boolean);
  toast(`${saved} ${saved === 1 ? "foto agregada" : "fotos agregadas"}${notes.length ? ` · ${notes.join(", ")}` : ""}`);
}

function renderDetailNote(photo) {
  const node = $("#detailNote");
  node.textContent = photo.note || "Agregar una nota";
  node.classList.toggle("empty", !photo.note);
}
function openDetail(id, { reopen = false } = {}) {
  const photo = state.photos.find((item) => item.id === id); if (!photo) return;
  state.activePhoto = photo;
  state.activeFolderId = photo.folderId;
  $("#detailImage").src = urlFor(photo);
  $("#detailName").textContent = photo.name;
  $("#detailFolder").textContent = folderPath(photo.folderId).join(" / ");
  renderDetailNote(photo);
  const siblings = detailSiblings();
  const position = siblings.findIndex((item) => item.id === photo.id);
  $("#detailDate").textContent = `${siblings.length > 1 ? `${position + 1} de ${siblings.length} · ` : ""}${formatDate(photo.createdAt)}`;
  resetPhotoZoom();
  // "reopen" es volver desde el editor de marcado a la MISMA foto (la capa de detalle
  // ya estaba empujada al historial de antes) — no es una navegación nueva.
  if (!reopen) pushBackLayer();
  showView("detailView");
}

// Deslizar entre fotos en el visor: revisar un relevamiento de 40 fotos ya no es abrir
// y cerrar cada una. El orden es el mismo de la grilla (más nueva primero). Cambiar de
// foto no es una navegación nueva: el atrás sigue volviendo a la carpeta.
function detailSiblings() { return state.activePhoto ? photosIn(state.activePhoto.folderId).slice().reverse() : []; }
function stepDetail(delta) {
  const siblings = detailSiblings();
  const index = siblings.findIndex((item) => item.id === state.activePhoto?.id);
  const next = siblings[index + delta];
  if (!next) return false;
  openDetail(next.id, { reopen: true });
  return true;
}

// --- Zoom con pellizco sobre la foto en detalle: el navegador desactiva el
// pinch-zoom nativo de la página cuando la app corre instalada como PWA (modo
// standalone), así que hay que implementarlo a mano con transform CSS. ---
const photoZoom = { scale: 1, x: 0, y: 0, contentW: 0, contentH: 0, offX: 0, offY: 0 };
// La foto se muestra con object-fit:contain (se ve completa, no recortada), lo que
// suele dejar franjas vacías a los costados o arriba/abajo si su relación de aspecto
// no coincide con la del recuadro. El pellizco escala el <img> entero (franjas
// incluidas) desde su esquina superior izquierda, así que hay que calcular dónde
// caen los bordes reales de la foto dentro de ese recuadro para no dejar panear
// hacia la franja vacía en vez de hacia el resto de la imagen.
function computePhotoContentBox() {
  const img = $("#detailImage");
  const rect = $("#detailImageWrap").getBoundingClientRect();
  const iw = img.naturalWidth, ih = img.naturalHeight;
  if (!iw || !ih || !rect.width || !rect.height) { photoZoom.contentW = rect.width; photoZoom.contentH = rect.height; photoZoom.offX = 0; photoZoom.offY = 0; return; }
  if (iw / ih > rect.width / rect.height) { photoZoom.contentW = rect.width; photoZoom.contentH = rect.width * ih / iw; }
  else { photoZoom.contentH = rect.height; photoZoom.contentW = rect.height * iw / ih; }
  photoZoom.offX = (rect.width - photoZoom.contentW) / 2;
  photoZoom.offY = (rect.height - photoZoom.contentH) / 2;
}
function applyPhotoZoom() { $("#detailImage").style.transform = `translate(${photoZoom.x}px, ${photoZoom.y}px) scale(${photoZoom.scale})`; }
function resetPhotoZoom() { photoZoom.scale = 1; photoZoom.x = 0; photoZoom.y = 0; applyPhotoZoom(); }
function clampAxis(size, offset, scale, containerSize, current) {
  const scaledSize = size * scale, scaledOffset = offset * scale;
  if (scaledSize <= containerSize) return (containerSize - scaledSize) / 2 - scaledOffset;
  return Math.min(-scaledOffset, Math.max(containerSize - scaledSize - scaledOffset, current));
}
function clampPhotoZoom(wrapRect) {
  photoZoom.x = clampAxis(photoZoom.contentW, photoZoom.offX, photoZoom.scale, wrapRect.width, photoZoom.x);
  photoZoom.y = clampAxis(photoZoom.contentH, photoZoom.offY, photoZoom.scale, wrapRect.height, photoZoom.y);
}
(function setupPhotoZoom() {
  const wrap = $("#detailImageWrap");
  let pinchDist = 0, pinchStartScale = 1, pinchAnchor = null;
  let panStart = null, panOrigin = null;
  let lastTapTime = 0;
  let swipe = null;
  wrap.addEventListener("touchstart", (e) => {
    const rect = wrap.getBoundingClientRect();
    computePhotoContentBox();
    if (e.touches.length === 2) {
      e.preventDefault();
      pinchDist = Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY);
      pinchStartScale = photoZoom.scale;
      pinchAnchor = { x: (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left, y: (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top };
      panStart = null;
      swipe = null;
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTapTime < 300) {
        e.preventDefault();
        const tapX = e.touches[0].clientX - rect.left, tapY = e.touches[0].clientY - rect.top;
        if (photoZoom.scale > 1) { resetPhotoZoom(); }
        else {
          photoZoom.scale = 2.5;
          photoZoom.x = tapX - tapX * photoZoom.scale;
          photoZoom.y = tapY - tapY * photoZoom.scale;
          clampPhotoZoom(rect);
          applyPhotoZoom();
        }
        lastTapTime = 0;
        return;
      }
      lastTapTime = now;
      if (photoZoom.scale > 1) { panStart = { x: e.touches[0].clientX, y: e.touches[0].clientY }; panOrigin = { x: photoZoom.x, y: photoZoom.y }; }
      else swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: now, dx: 0, dy: 0 };
    }
  }, { passive: false });
  wrap.addEventListener("touchmove", (e) => {
    const rect = wrap.getBoundingClientRect();
    if (e.touches.length === 2 && pinchDist) {
      e.preventDefault();
      const dist = Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY);
      const newScale = Math.min(4, Math.max(1, pinchStartScale * (dist / pinchDist)));
      const localX = (pinchAnchor.x - photoZoom.x) / photoZoom.scale, localY = (pinchAnchor.y - photoZoom.y) / photoZoom.scale;
      photoZoom.scale = newScale;
      photoZoom.x = pinchAnchor.x - localX * newScale;
      photoZoom.y = pinchAnchor.y - localY * newScale;
      clampPhotoZoom(rect);
      applyPhotoZoom();
    } else if (e.touches.length === 1 && swipe) {
      swipe.dx = e.touches[0].clientX - swipe.x;
      swipe.dy = e.touches[0].clientY - swipe.y;
      if (Math.abs(swipe.dx) > Math.abs(swipe.dy)) { e.preventDefault(); $("#detailImage").style.transform = `translateX(${swipe.dx}px)`; }
    } else if (e.touches.length === 1 && panStart) {
      e.preventDefault();
      photoZoom.x = panOrigin.x + (e.touches[0].clientX - panStart.x);
      photoZoom.y = panOrigin.y + (e.touches[0].clientY - panStart.y);
      clampPhotoZoom(rect);
      applyPhotoZoom();
    }
  }, { passive: false });
  wrap.addEventListener("touchend", (e) => {
    if (swipe && e.touches.length === 0) {
      const { dx, dy, t } = swipe;
      swipe = null;
      const isSwipe = Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - t < 800;
      // Deslizar a la izquierda muestra la siguiente, como en la galería de Android.
      if (!(isSwipe && stepDetail(dx < 0 ? 1 : -1))) applyPhotoZoom();
      return;
    }
    if (e.touches.length < 2) pinchDist = 0;
    if (e.touches.length === 0) { panStart = null; if (photoZoom.scale <= 1) resetPhotoZoom(); }
  });
  wrap.addEventListener("touchcancel", () => { pinchDist = 0; panStart = null; swipe = null; applyPhotoZoom(); });
})();

// --- Editor de marcado ---
// Todas las marcas (flecha, recuadro, texto y trazo libre) viven como objetos en
// state.annotations. Nada se hornea en píxeles hasta tocar "Listo", y la lista de
// marcas se guarda junto a la foto (photo.marks) sobre el original intacto
// (photo.originalBlob), así una foto se puede re-marcar sin perder calidad ni
// sin quedar atada a las marcas que ya tenía.
const canvas = $("#annotationCanvas"); const context = canvas.getContext("2d"); let editorImage = new Image();
const MAX_EDIT_SIDE = 2560;
function drawBase() { context.clearRect(0, 0, canvas.width, canvas.height); context.drawImage(editorImage, 0, 0, canvas.width, canvas.height); }
function strokeWidth() { return Math.max(4, canvas.width / 180); }
function fontFor(a) { return `bold ${a.fontSize}px sans-serif`; }
function labelFor(type) { return type === "arrow" ? "flecha" : type === "box" ? "recuadro" : type === "draw" ? "trazo" : "texto"; }
function drawArrowShape(a) {
  context.strokeStyle = a.color; context.fillStyle = a.color; context.lineWidth = a.width || strokeWidth(); context.lineCap = "round";
  const angle = Math.atan2(a.y2 - a.y1, a.x2 - a.x1);
  const size = Math.max(15, canvas.width / 32);
  context.beginPath();
  context.moveTo(a.x1, a.y1); context.lineTo(a.x2, a.y2);
  context.lineTo(a.x2 - size * Math.cos(angle - Math.PI / 6), a.y2 - size * Math.sin(angle - Math.PI / 6));
  context.moveTo(a.x2, a.y2);
  context.lineTo(a.x2 - size * Math.cos(angle + Math.PI / 6), a.y2 - size * Math.sin(angle + Math.PI / 6));
  context.stroke();
}
function drawBoxShape(a) { context.strokeStyle = a.color; context.lineWidth = a.width || strokeWidth(); context.strokeRect(a.x, a.y, a.w, a.h); }
function drawTextShape(a) { context.fillStyle = a.color; context.font = fontFor(a); context.fillText(a.text, a.x, a.y); }
function drawFreehandShape(a) {
  if (!a.points || a.points.length === 0) return;
  context.strokeStyle = a.color; context.lineWidth = a.width || strokeWidth(); context.lineCap = "round"; context.lineJoin = "round";
  context.beginPath();
  context.moveTo(a.points[0].x, a.points[0].y);
  for (let i = 1; i < a.points.length; i++) context.lineTo(a.points[i].x, a.points[i].y);
  if (a.points.length === 1) context.lineTo(a.points[0].x + 0.1, a.points[0].y);
  context.stroke();
}
function drawAnnotation(a) {
  if (a.type === "arrow") drawArrowShape(a);
  else if (a.type === "box") drawBoxShape(a);
  else if (a.type === "draw") drawFreehandShape(a);
  else drawTextShape(a);
}
function annotationHandles(a) {
  if (a.type === "arrow") return [{ key: "start", x: a.x1, y: a.y1 }, { key: "end", x: a.x2, y: a.y2 }];
  if (a.type === "box") return [{ key: "tl", x: a.x, y: a.y }, { key: "tr", x: a.x + a.w, y: a.y }, { key: "bl", x: a.x, y: a.y + a.h }, { key: "br", x: a.x + a.w, y: a.y + a.h }];
  if (a.type === "draw") return [];
  context.font = fontFor(a);
  return [{ key: "resize", x: a.x + context.measureText(a.text).width + 12, y: a.y }];
}
function drawHandles(a) {
  const r = Math.max(9, canvas.width / 90);
  annotationHandles(a).forEach((h) => {
    context.fillStyle = "#ffffff"; context.strokeStyle = a.color; context.lineWidth = 2;
    context.beginPath(); context.arc(h.x, h.y, r, 0, Math.PI * 2); context.fill(); context.stroke();
  });
}
function selectedAnnotation() { return state.annotations.find((a) => a.id === state.selectedAnnotationId); }
function fullRedraw() {
  drawBase();
  state.annotations.forEach(drawAnnotation);
  const selected = selectedAnnotation();
  if (selected) drawHandles(selected);
}
function cloneAnnotations(list) {
  return (list || []).map((a) => (a.points ? { ...a, points: a.points.map((p) => ({ x: p.x, y: p.y })) } : { ...a }));
}
function openEditorForPhoto(photo) {
  state.editorPhoto = photo;
  const source = photo.originalBlob || photo.blob;
  const url = URL.createObjectURL(source);
  editorImage = new Image();
  editorImage.onload = () => {
    URL.revokeObjectURL(url);
    const ratio = Math.min(MAX_EDIT_SIDE / editorImage.width, MAX_EDIT_SIDE / editorImage.height, 1);
    canvas.width = Math.round(editorImage.width * ratio);
    canvas.height = Math.round(editorImage.height * ratio);
    state.annotations = cloneAnnotations(photo.marks);
    state.selectedAnnotationId = null;
    deactivateTool();
    fullRedraw();
    pushBackLayer();
    showView("editorView");
  };
  editorImage.onerror = () => { URL.revokeObjectURL(url); showError("No se pudo abrir la foto para marcarla."); };
  editorImage.src = url;
}
function point(event) { const rect = canvas.getBoundingClientRect(); const touch = event.touches?.[0] || event; return { x: (touch.clientX - rect.left) * canvas.width / rect.width, y: (touch.clientY - rect.top) * canvas.height / rect.height }; }
function deactivateTool() {
  state.tool = null;
  document.querySelectorAll(".tool[data-tool]").forEach((button) => button.classList.remove("active"));
}
function distanceToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
function annotationBoundsHit(a, p) {
  const pad = 14;
  if (a.type === "arrow") return distanceToSegment(p, { x: a.x1, y: a.y1 }, { x: a.x2, y: a.y2 }) <= pad;
  if (a.type === "box") {
    const x0 = Math.min(a.x, a.x + a.w), x1 = Math.max(a.x, a.x + a.w), y0 = Math.min(a.y, a.y + a.h), y1 = Math.max(a.y, a.y + a.h);
    return p.x >= x0 - pad && p.x <= x1 + pad && p.y >= y0 - pad && p.y <= y1 + pad;
  }
  if (a.type === "draw") {
    const reach = pad + (a.width || 0) / 2;
    for (let i = 1; i < a.points.length; i++) if (distanceToSegment(p, a.points[i - 1], a.points[i]) <= reach) return true;
    return a.points.length === 1 && Math.hypot(p.x - a.points[0].x, p.y - a.points[0].y) <= reach;
  }
  context.font = fontFor(a);
  const width = context.measureText(a.text).width;
  return p.x >= a.x - pad && p.x <= a.x + width + pad && p.y >= a.y - a.fontSize - pad && p.y <= a.y + pad;
}
function findAnnotationAt(p) {
  for (let i = state.annotations.length - 1; i >= 0; i--) if (annotationBoundsHit(state.annotations[i], p)) return state.annotations[i];
  return null;
}
function findHandleAt(a, p) {
  const r = Math.max(14, canvas.width / 70);
  for (const h of annotationHandles(a)) if (Math.hypot(p.x - h.x, p.y - h.y) <= r) return h.key;
  return null;
}
function translateAnnotation(a, dx, dy) {
  if (a.type === "arrow") { a.x1 += dx; a.y1 += dy; a.x2 += dx; a.y2 += dy; }
  else if (a.type === "draw") a.points.forEach((p) => { p.x += dx; p.y += dy; });
  else { a.x += dx; a.y += dy; }
}
function resizeAnnotation(a, handleKey, p) {
  if (a.type === "arrow") {
    if (handleKey === "start") { a.x1 = p.x; a.y1 = p.y; } else { a.x2 = p.x; a.y2 = p.y; }
  } else if (a.type === "box") {
    const opposite = {
      tl: { x: a.x + a.w, y: a.y + a.h }, tr: { x: a.x, y: a.y + a.h },
      bl: { x: a.x + a.w, y: a.y }, br: { x: a.x, y: a.y },
    }[handleKey];
    a.x = Math.min(opposite.x, p.x); a.y = Math.min(opposite.y, p.y);
    a.w = Math.abs(p.x - opposite.x); a.h = Math.abs(p.y - opposite.y);
  } else if (a.type === "text") {
    context.font = fontFor(a);
    const currentWidth = context.measureText(a.text).width || 1;
    const desiredWidth = Math.max(10, p.x - a.x);
    a.fontSize = Math.min(160, Math.max(12, a.fontSize * (desiredWidth / currentWidth)));
  }
}
function normalizeBox(a) {
  if (a.w < 0) { a.x += a.w; a.w = -a.w; }
  if (a.h < 0) { a.y += a.h; a.h = -a.h; }
}
let interaction = null;
canvas.addEventListener("pointerdown", (event) => {
  const p = point(event);
  const selected = selectedAnnotation();
  if (selected) {
    const handleKey = findHandleAt(selected, p);
    if (handleKey) { interaction = { mode: "resize", id: selected.id, handleKey }; return; }
  }
  const hit = findAnnotationAt(p);
  if (hit) {
    state.selectedAnnotationId = hit.id;
    interaction = { mode: "move", id: hit.id, start: p, moved: false, longPressTimer: null };
    interaction.longPressTimer = setTimeout(() => {
      if (!interaction || interaction.moved) return;
      interaction.longPressTimer = null;
      interaction = null;
      askConfirm("Eliminar marca", `¿Eliminar este ${labelFor(hit.type)}?`, "Eliminar", true).then((ok) => {
        if (!ok) return;
        state.annotations = state.annotations.filter((a) => a.id !== hit.id);
        if (state.selectedAnnotationId === hit.id) state.selectedAnnotationId = null;
        fullRedraw();
      });
    }, 550);
    fullRedraw();
    return;
  }
  if (state.selectedAnnotationId) { state.selectedAnnotationId = null; fullRedraw(); }
  if (state.tool === "text") {
    const color = state.color;
    deactivateTool();
    askText("Texto sobre la foto", { placeholder: "Ej. Fisura", okLabel: "Agregar" }).then((label) => {
      if (!label) return;
      const a = { id: newId(), type: "text", x: p.x, y: p.y, text: label, color, fontSize: Math.max(20, canvas.width / 23) };
      state.annotations.push(a);
      state.selectedAnnotationId = a.id;
      fullRedraw();
    });
    return;
  }
  if (state.tool === "arrow" || state.tool === "box") {
    const a = state.tool === "arrow"
      ? { id: newId(), type: "arrow", x1: p.x, y1: p.y, x2: p.x, y2: p.y, color: state.color, width: strokeWidth() }
      : { id: newId(), type: "box", x: p.x, y: p.y, w: 0, h: 0, color: state.color, width: strokeWidth() };
    state.annotations.push(a);
    interaction = { mode: "create", id: a.id };
    return;
  }
  if (state.tool === "draw") {
    const a = { id: newId(), type: "draw", points: [p], color: state.color, width: strokeWidth() };
    state.annotations.push(a);
    interaction = { mode: "create", id: a.id };
    canvas.setPointerCapture(event.pointerId);
    return;
  }
});
canvas.addEventListener("pointermove", (event) => {
  if (!interaction) return;
  const p = point(event);
  if (interaction.mode === "create") {
    const a = state.annotations.find((x) => x.id === interaction.id);
    if (!a) return;
    if (a.type === "arrow") { a.x2 = p.x; a.y2 = p.y; }
    else if (a.type === "draw") a.points.push(p);
    else { a.w = p.x - a.x; a.h = p.y - a.y; }
    fullRedraw();
    return;
  }
  if (interaction.mode === "move") {
    const moved = Math.hypot(p.x - interaction.start.x, p.y - interaction.start.y);
    if (!interaction.moved && moved > 6) {
      if (interaction.longPressTimer) { clearTimeout(interaction.longPressTimer); interaction.longPressTimer = null; }
      interaction.moved = true;
    }
    if (interaction.moved) {
      const a = state.annotations.find((x) => x.id === interaction.id);
      if (a) { translateAnnotation(a, p.x - interaction.start.x, p.y - interaction.start.y); interaction.start = p; fullRedraw(); }
    }
    return;
  }
  if (interaction.mode === "resize") {
    const a = state.annotations.find((x) => x.id === interaction.id);
    if (a) { resizeAnnotation(a, interaction.handleKey, p); fullRedraw(); }
  }
});
canvas.addEventListener("pointerup", () => {
  if (!interaction) return;
  if (interaction.mode === "create") {
    const a = state.annotations.find((x) => x.id === interaction.id);
    if (a) {
      const tooSmall = a.type === "arrow" ? Math.hypot(a.x2 - a.x1, a.y2 - a.y1) < 6
        : a.type === "draw" ? a.points.length < 2
        : Math.abs(a.w) < 6 && Math.abs(a.h) < 6;
      if (tooSmall) state.annotations = state.annotations.filter((x) => x.id !== a.id);
      else if (a.type === "draw") state.selectedAnnotationId = null;
      else { if (a.type === "box") normalizeBox(a); state.selectedAnnotationId = a.id; }
    }
    deactivateTool();
    fullRedraw();
  }
  if (interaction.mode === "move" && interaction.longPressTimer) clearTimeout(interaction.longPressTimer);
  interaction = null;
});
canvas.addEventListener("pointercancel", () => {
  if (interaction) { if (interaction.longPressTimer) clearTimeout(interaction.longPressTimer); interaction = null; }
});
$("#undoButton").onclick = () => {
  if (!state.annotations.length) return;
  const removed = state.annotations.pop();
  if (state.selectedAnnotationId === removed.id) state.selectedAnnotationId = null;
  fullRedraw();
};
$("#saveMarksButton").onclick = () => {
  const photo = state.editorPhoto;
  if (!photo) { requestBack(); return; }
  state.selectedAnnotationId = null;
  fullRedraw();
  canvas.toBlob(async (blob) => {
    try {
      if (!blob) throw new Error("sin blob");
      if (!photo.originalBlob) photo.originalBlob = photo.blob;
      photo.blob = blob;
      photo.thumb = (await thumbFromSource(canvas, canvas.width, canvas.height)) || photo.thumb;
      photo.marks = cloneAnnotations(state.annotations);
      await idbPutPhoto(photo);
      releaseUrl(photo.id);
      requestBack();
      toast("Marcas guardadas");
    } catch (error) {
      console.error(error);
      showError("No se pudieron guardar las marcas.");
    }
  }, "image/jpeg", 0.92);
};

// --- Navegación y acciones ---
document.addEventListener("click", (event) => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "capture") requestCapture();
  if (action === "gallery") goHome();
  if (action === "back") requestBack();
  if (action === "up") requestBack();
  if (action === "cancel-marks") requestBack();

  const folderMenu = event.target.closest("[data-folder-menu]");
  if (folderMenu) { openFolderActions(folderMenu.dataset.folderMenu); return; }
  const folderOpen = event.target.closest("[data-folder]");
  if (folderOpen) {
    if (longPressTriggered) { longPressTriggered = false; return; }
    const id = folderOpen.dataset.folder;
    if (state.folderSelectMode) { toggleFolderSelection(id); return; }
    state.activeFolderId = id; state.search = ""; $("#searchInput").value = "";
    pushBackLayer();
    showFolderView(); return;
  }
  const card = event.target.closest(".photo-card");
  if (card) {
    if (longPressTriggered) { longPressTriggered = false; return; }
    if (state.photoSelectMode) { togglePhotoSelection(card.dataset.id); return; }
    openDetail(card.dataset.id); return;
  }
  const tool = event.target.closest("[data-tool]");
  if (tool) { state.tool = tool.dataset.tool; document.querySelectorAll(".tool[data-tool]").forEach((button) => button.classList.toggle("active", button === tool)); }
  const color = event.target.closest("[data-color]");
  if (color) { state.color = color.dataset.color; document.querySelectorAll(".color").forEach((button) => button.classList.toggle("active", button === color)); }
  const folderAction = event.target.closest("[data-folder-action]");
  if (folderAction) runFolderAction(folderAction.dataset.folderAction);
  const moveTarget = event.target.closest("[data-move-target]");
  if (moveTarget) moveSelectedFoldersTo(moveTarget.dataset.moveTarget || null);
  const photoTarget = event.target.closest("[data-photo-target]");
  if (photoTarget) applyPhotoTarget(photoTarget.dataset.photoTarget);
  const pickTarget = event.target.closest("[data-pick-folder]");
  if (pickTarget) resolveFolderPick(pickTarget.dataset.pickFolder);
  const quickNote = event.target.closest("[data-quick-note]");
  if (quickNote) { $("#editNote").value = quickNote.dataset.quickNote; renderQuickNotes(); }
  const lensTarget = event.target.closest("[data-lens]");
  if (lensTarget) selectLens(lensTarget.dataset.lens);
});

let longPressTimer = null;
let longPressTriggered = false;
let longPressStartPos = null;
document.addEventListener("pointerdown", (e) => {
  const card = e.target.closest(".folder-open, .photo-card");
  if (!card) return;
  longPressTriggered = false;
  longPressStartPos = { x: e.clientX, y: e.clientY };
  longPressTimer = setTimeout(() => {
    longPressTriggered = true;
    if (card.classList.contains("folder-open")) {
      toggleFolderSelection(card.dataset.folder);
    } else {
      togglePhotoSelection(card.dataset.id);
    }
  }, 550);
});
document.addEventListener("pointerup", () => clearTimeout(longPressTimer));
document.addEventListener("pointercancel", () => clearTimeout(longPressTimer));
document.addEventListener("pointermove", (e) => { if (longPressStartPos && Math.hypot(e.clientX - longPressStartPos.x, e.clientY - longPressStartPos.y) > 10) clearTimeout(longPressTimer); });

function toggleFolderSelection(id) {
  if (state.folderSelection.has(id)) state.folderSelection.delete(id); else state.folderSelection.add(id);
  if (state.folderSelection.size === 0) { exitFolderSelectMode(); return; }
  // El modo selección es una capa más para el atrás del sistema: entrar en él empuja
  // una entrada de historial, así el gesto atrás sale de la selección en vez de
  // cerrar la pantalla (o la app) que hay debajo.
  if (!state.folderSelectMode) { state.folderSelectMode = true; pushBackLayer(); }
  renderFolderSelectBar();
  refreshCurrentList();
}
// "Todo" es lo que está en pantalla en este momento (las carpetas del nivel abierto,
// o los resultados de la búsqueda), no todas las carpetas de la app — leerlo del DOM
// hace que coincida siempre con lo que el usuario ve, sin duplicar la lógica de qué
// se está mostrando.
function visibleFolderIds() { return [...document.querySelectorAll(".view.active [data-folder]")].map((el) => el.dataset.folder); }
function visiblePhotoIds() { return [...document.querySelectorAll(".view.active .photo-card")].map((el) => el.dataset.id); }
function renderFolderSelectBar() {
  const n = state.folderSelection.size;
  $("#folderSelectBar").hidden = !state.folderSelectMode;
  $("#folderSelectCount").textContent = `${n} ${n === 1 ? "carpeta seleccionada" : "carpetas seleccionadas"}`;
  const visible = visibleFolderIds();
  const allSelected = visible.length > 0 && visible.every((id) => state.folderSelection.has(id));
  $("#folderSelectAll").textContent = allSelected ? "Quitar todo" : "Seleccionar todo";
}
// Igual que con los <dialog>: salir de la selección puede venir del gesto atrás (y
// entonces la entrada de historial ya se consumió) o de un botón propio / del final
// de una acción en lote (y entonces hay que consumirla sin disparar otro cierre).
let closingSelectionFromHistory = false;
function syncSelectionExit() {
  if (closingSelectionFromHistory) { closingSelectionFromHistory = false; return; }
  if (backDepth > 0) { suppressNextPop = true; history.back(); }
}
function exitFolderSelectMode() {
  const wasActive = state.folderSelectMode;
  state.folderSelection.clear();
  state.folderSelectMode = false;
  renderFolderSelectBar();
  refreshCurrentList();
  if (wasActive) syncSelectionExit();
}
$("#folderSelectCancel").onclick = () => requestBack();
$("#folderSelectAll").onclick = () => {
  const visible = visibleFolderIds();
  const allSelected = visible.length > 0 && visible.every((id) => state.folderSelection.has(id));
  if (allSelected) { requestBack(); return; }
  visible.forEach((id) => state.folderSelection.add(id));
  renderFolderSelectBar();
  refreshCurrentList();
};
$("#folderSelectExport").onclick = () => exportFolders([...state.folderSelection]);
$("#folderSelectDelete").onclick = async () => {
  const ids = [...state.folderSelection];
  if (!ids.length) return;
  const label = ids.length > 1 ? `las ${ids.length} carpetas seleccionadas` : `la carpeta "${folderById(ids[0])?.name}"`;
  if (!(await askConfirm("Eliminar carpetas", `¿Eliminar ${label}?${deletionWarning(ids)}`, "Eliminar", true))) return;
  for (const id of ids) await removeFolder(id);
  exitFolderSelectMode();
};
$("#folderSelectMove").onclick = () => openMoveFolderDialog([...state.folderSelection]);
function openMoveFolderDialog(ids) {
  const blocked = new Set(ids.flatMap((id) => [id, ...descendantIds(id)]));
  const targets = orderedFolders().filter(({ folder }) => !blocked.has(folder.id));
  $("#moveFolderList").innerHTML = `<li><button type="button" data-move-target="">— Nivel principal —</button></li>` +
    targets.map(({ folder, depth }) => `<li><button type="button" data-move-target="${esc(folder.id)}">${indent(depth)}${esc(folder.name)}</button></li>`).join("");
  $("#moveFolderDialog").showModal();
}
// Cancelar el diálogo tiene que dejar la selección como estaba: si vino del menú ⋮
// de una sola carpeta, la selección era temporal y no hay barra de selección visible.
$("#moveFolderDialog").addEventListener("close", () => { if (!state.folderSelectMode) state.folderSelection.clear(); });
async function moveSelectedFoldersTo(targetId) {
  for (const id of state.folderSelection) {
    const folder = folderById(id);
    if (folder) folder.parentId = targetId || null;
  }
  await saveFolders();
  $("#moveFolderDialog").close();
  exitFolderSelectMode();
  toast("Carpetas movidas");
}

function togglePhotoSelection(id) {
  if (state.photoSelection.has(id)) state.photoSelection.delete(id); else state.photoSelection.add(id);
  if (state.photoSelection.size === 0) { exitPhotoSelectMode(); return; }
  if (!state.photoSelectMode) { state.photoSelectMode = true; pushBackLayer(); }
  renderPhotoSelectBar();
  refreshCurrentList();
}
function renderPhotoSelectBar() {
  const n = state.photoSelection.size;
  $("#photoSelectBar").hidden = !state.photoSelectMode;
  $("#photoSelectCount").textContent = `${n} ${n === 1 ? "foto seleccionada" : "fotos seleccionadas"}`;
  const visible = visiblePhotoIds();
  const allSelected = visible.length > 0 && visible.every((id) => state.photoSelection.has(id));
  $("#photoSelectAll").textContent = allSelected ? "Quitar todo" : "Seleccionar todo";
}
function exitPhotoSelectMode() {
  const wasActive = state.photoSelectMode;
  state.photoSelection.clear();
  state.photoSelectMode = false;
  renderPhotoSelectBar();
  refreshCurrentList();
  if (wasActive) syncSelectionExit();
}
$("#photoSelectCancel").onclick = () => requestBack();
$("#photoSelectAll").onclick = () => {
  const visible = visiblePhotoIds();
  const allSelected = visible.length > 0 && visible.every((id) => state.photoSelection.has(id));
  if (allSelected) { requestBack(); return; }
  visible.forEach((id) => state.photoSelection.add(id));
  renderPhotoSelectBar();
  refreshCurrentList();
};
$("#photoSelectDelete").onclick = async () => {
  const ids = [...state.photoSelection];
  if (!ids.length) return;
  deletePhotosWithUndo(ids);
  exitPhotoSelectMode();
};
function openPhotoTargetDialog(mode) {
  state.photoMoveMode = mode;
  $("#photoTargetTitle").textContent = mode === "copy" ? "Copiar a" : "Mover a";
  $("#photoTargetList").innerHTML = orderedFolders()
    .map(({ folder, depth }) => `<li><button type="button" data-photo-target="${esc(folder.id)}">${indent(depth)}${esc(folder.name)}</button></li>`)
    .join("");
  $("#photoTargetDialog").showModal();
}
$("#photoSelectMove").onclick = () => openPhotoTargetDialog("move");
$("#photoSelectCopy").onclick = () => openPhotoTargetDialog("copy");
async function applyPhotoTarget(targetId) {
  const ids = [...state.photoSelection];
  const target = folderById(targetId);
  if (!target) return;
  try {
    for (const id of ids) {
      const photo = state.photos.find((item) => item.id === id);
      if (!photo) continue;
      if (state.photoMoveMode === "copy") {
        const copy = { ...photo, id: newId(), folderId: target.id, seq: nextSeqFor(target.id) };
        copy.name = autoName(target, copy.seq);
        await idbPutPhoto(copy);
        state.photos.push(copy);
      } else {
        // Copiar ya renombraba según la carpeta destino y mover no: quedaba
        // "Manzana 3 - 004" dentro de "Manzana 5", y así salía en el zip. Solo se
        // renombra si el nombre era el automático; uno escrito a mano se respeta.
        const source = folderById(photo.folderId);
        const wasAutoNamed = source && photo.name === autoName(source, photo.seq);
        const seq = nextSeqFor(target.id);
        photo.folderId = target.id;
        photo.seq = seq;
        if (wasAutoNamed) photo.name = autoName(target, seq);
        await idbPutPhoto(photo);
      }
    }
    toast(state.photoMoveMode === "copy" ? "Fotos copiadas" : "Fotos movidas");
  } catch (error) {
    console.error(error);
    showError("No se pudo completar la operación.");
  }
  $("#photoTargetDialog").close();
  exitPhotoSelectMode();
}

// --- Carpetas: crear, renombrar, mover, eliminar ---
// El padre de una carpeta nueva lo define desde dónde se la creó (home = nivel
// principal, dentro de una carpeta = subcarpeta de esa). No hay desplegable de
// jerarquía: el contexto ya tiene la respuesta.
function openFolderCreateDialog(parentId) {
  state.pendingParentId = parentId || null;
  const parent = parentId ? folderById(parentId) : null;
  $("#folderCreateTitle").textContent = parent ? "Nueva subcarpeta" : "Nueva carpeta";
  $("#folderCreateHint").textContent = parent ? `Se creará dentro de "${parent.name}".` : "Se creará en el nivel principal.";
  $("#newFolderInput").value = "";
  $("#folderCreateDialog").showModal();
  setTimeout(() => $("#newFolderInput").focus(), 50);
}
$("#newFolderButtonHome").onclick = () => openFolderCreateDialog(null);
$("#newFolderButtonFolder").onclick = () => openFolderCreateDialog(state.activeFolderId);
$("#confirmFolder").onclick = async () => {
  const name = $("#newFolderInput").value.trim();
  const parentId = state.pendingParentId;
  if (!name) { showError("Poné un nombre para la carpeta."); return; }
  if (childFolders(parentId).some((folder) => folder.name.toLowerCase() === name.toLowerCase())) {
    showError("Ya hay una carpeta con ese nombre en este mismo lugar.");
    return;
  }
  const folder = { id: newId(), name, parentId: parentId || null };
  state.folders.push(folder);
  await saveFolders();
  $("#folderCreateDialog").close();
  if (state.afterFolderPick) { const callback = state.afterFolderPick; state.afterFolderPick = null; callback(folder.id); return; }
  state.activeFolderId = folder.id;
  showFolderView();
  toast(`Carpeta "${folder.name}" creada`);
};
$("#newFolderInput").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); $("#confirmFolder").click(); } });

function openFolderActions(id) {
  const folder = folderById(id);
  if (!folder) return;
  state.actionsFolderId = id;
  $("#folderActionsTitle").textContent = folder.name;
  $("#folderActionsDialog").showModal();
}
// Borrar una carpeta se lleva todo lo que tiene adentro, así que el aviso dice
// exactamente qué se pierde. Para conservar las fotos hay que moverlas antes.
function deletionWarning(ids) {
  const all = new Set(ids.flatMap((id) => [id, ...descendantIds(id)]));
  const photos = state.photos.filter((photo) => all.has(photo.folderId)).length;
  const subs = all.size - ids.length;
  const parts = [];
  if (subs) parts.push(`${subs} ${subs === 1 ? "subcarpeta" : "subcarpetas"}`);
  if (photos) parts.push(`${photos} ${photos === 1 ? "foto" : "fotos"}`);
  return parts.length ? ` Se borran también ${parts.join(" y ")}. No se puede deshacer.` : "";
}
function runFolderAction(action) {
  const id = state.actionsFolderId;
  const folder = folderById(id);
  $("#folderActionsDialog").close();
  if (!folder) return;
  if (action === "export") { exportFolders([id]); return; }
  if (action === "note") { openFolderNoteDialog(id); return; }
  if (action === "sub") { openFolderCreateDialog(id); return; }
  if (action === "rename") { renameFolder(id); return; }
  if (action === "move") { state.folderSelection = new Set([id]); state.folderSelectMode = false; openMoveFolderDialog([id]); return; }
  if (action === "delete") askConfirm("Eliminar carpeta", `¿Eliminar la carpeta "${folder.name}"?${deletionWarning([id])}`, "Eliminar", true).then((ok) => { if (ok) removeFolder(id); });
}
async function removeFolder(id) {
  const folder = folderById(id);
  if (!folder) return;
  const doomed = new Set([id, ...descendantIds(id)]);
  try {
    for (const photo of state.photos.filter((item) => doomed.has(item.folderId))) {
      await idbDeletePhoto(photo.id);
      releaseUrl(photo.id);
    }
    state.photos = state.photos.filter((photo) => !doomed.has(photo.folderId));
    state.folders = state.folders.filter((item) => !doomed.has(item.id));
    await saveFolders();
    if (doomed.has(state.activeFolderId)) state.activeFolderId = folderById(folder.parentId) ? folder.parentId : null;
    if (state.activeFolderId) showFolderView(); else goHome();
  } catch (error) {
    console.error(error);
    showError("No se pudo borrar la carpeta.");
  }
}
// La nota de carpeta es el contexto que no cabe en el nombre y que no pertenece a
// ninguna foto en particular: cuándo se hizo, quién estaba, qué quedó pendiente.
function openFolderNoteDialog(id) {
  const folder = folderById(id);
  if (!folder) return;
  state.actionsFolderId = id;
  $("#folderNoteTitle").textContent = `Nota de "${folder.name}"`;
  $("#folderNoteInput").value = folder.note || "";
  $("#folderNoteDialog").showModal();
  setTimeout(() => $("#folderNoteInput").focus(), 50);
}
$("#folderNoteCard").onclick = () => openFolderNoteDialog(state.activeFolderId);
$("#confirmFolderNote").onclick = async () => {
  const folder = folderById(state.actionsFolderId);
  if (!folder) return;
  const note = $("#folderNoteInput").value.trim();
  const had = !!folder.note;
  if (note) folder.note = note; else delete folder.note;
  await saveFolders();
  $("#folderNoteDialog").close();
  refreshCurrentList();
  toast(note ? "Nota guardada" : had ? "Nota borrada" : "Sin cambios");
};

async function renameFolder(id) {
  const folder = folderById(id);
  if (!folder) return;
  const input = await askText("Renombrar carpeta", { value: folder.name, okLabel: "Guardar" });
  if (!input || !input.trim() || input.trim() === folder.name) return;
  const name = input.trim();
  if (childFolders(folder.parentId).some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
    showError("Ya hay una carpeta con ese nombre en este mismo lugar.");
    return;
  }
  folder.name = name;
  await saveFolders();
  refreshCurrentList();
  toast("Carpeta renombrada");
}

function openFolderPickDialog(callback) {
  state.afterFolderPick = callback;
  $("#folderPickList").innerHTML = orderedFolders()
    .map(({ folder, depth }) => `<li><button type="button" data-pick-folder="${esc(folder.id)}">${indent(depth)}${esc(folder.name)}</button></li>`)
    .join("");
  $("#folderPickDialog").showModal();
}
function resolveFolderPick(id) {
  const callback = state.afterFolderPick;
  state.afterFolderPick = null;
  $("#folderPickDialog").close();
  if (callback) callback(id);
}
$("#folderPickNew").onclick = () => { $("#folderPickDialog").close(); openFolderCreateDialog(null); };

// --- Detalle de una foto ---
$("#markButton").onclick = () => { if (state.activePhoto) openEditorForPhoto(state.activePhoto); };
// Notas rápidas: en un relevamiento la misma observación se repite decenas de veces
// ("humedad en cielorraso"). En vez de pedirle al usuario que mantenga una lista de
// etiquetas, la app ofrece lo que él mismo ya escribió, ordenado por uso.
function frequentNotes(limit) {
  const counts = new Map();
  for (const photo of state.photos) {
    const note = (photo.note || "").trim();
    if (!note || note.length > 60) continue;
    counts.set(note, (counts.get(note) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([note]) => note);
}
function renderQuickNotes() {
  const current = $("#editNote").value.trim();
  const notes = frequentNotes(6).filter((note) => note !== current);
  $("#quickNotes").hidden = notes.length === 0;
  $("#quickNotes").innerHTML = notes.map((note) => `<button type="button" class="quick-note" data-quick-note="${esc(note)}">${esc(note)}</button>`).join("");
}
function openPhotoEdit(focusNote) {
  const photo = state.activePhoto; if (!photo) return;
  $("#editName").value = photo.name;
  $("#editNote").value = photo.note || "";
  renderQuickNotes();
  $("#photoEditDialog").showModal();
  if (focusNote) setTimeout(() => $("#editNote").focus(), 50);
}
$("#editButton").onclick = () => openPhotoEdit(false);
$("#detailNote").onclick = () => openPhotoEdit(true);
$("#editCancel").onclick = () => $("#photoEditDialog").close();
$("#editForm").onsubmit = async (event) => {
  event.preventDefault();
  const photo = state.activePhoto; if (!photo) return;
  try {
    photo.name = $("#editName").value.trim() || photo.name;
    photo.note = $("#editNote").value.trim();
    await idbPutPhoto(photo);
    $("#detailName").textContent = photo.name;
    renderDetailNote(photo);
    $("#photoEditDialog").close();
    toast("Cambios guardados");
  } catch (error) {
    console.error(error);
    showError("No se pudieron guardar los cambios.");
  }
};
// Con "Deshacer" no hace falta preguntar antes. Si hay otra foto en la carpeta, el
// visor pasa a la siguiente (como la galería de Android); si era la última, vuelve.
$("#deleteButton").onclick = () => {
  const photo = state.activePhoto;
  if (!photo) return;
  const moved = stepDetail(1) || stepDetail(-1);
  deletePhotosWithUndo([photo.id]);
  if (moved) { openDetail(state.activePhoto.id, { reopen: true }); return; }
  state.activePhoto = null;
  requestBack();
};

$("#cameraShutter").onclick = capturePhoto;
$("#cameraCancel").onclick = requestBack;
$("#cameraDone").onclick = requestBack;
$("#cameraFlip").onclick = flipCamera;
$("#cameraLens").onclick = openLensPicker;
$("#cameraTorch").onclick = toggleTorch;
$("#cameraStrip").onclick = (event) => { const thumb = event.target.closest("[data-burst-id]"); if (thumb) discardBurstPhoto(thumb.dataset.burstId); };
$("#importButton").onclick = () => $("#libraryInput").click();
// Fallback: si getUserMedia no está disponible se abre la cámara nativa, y ahí la
// carpeta destino es la que se eligió al pedir la cámara, no la que esté abierta.
$("#cameraInput").onchange = (event) => { const files = [...event.target.files]; event.target.value = ""; if (files.length) importFiles(files, state.captureFolderId); };
$("#libraryInput").onchange = (event) => { const files = [...event.target.files]; event.target.value = ""; if (files.length) importFiles(files); };
$("#searchInput").oninput = (event) => { state.search = event.target.value; renderHome(); };

// --- Exportar a .zip ---
let jszipPromise = null;
function loadJSZip() {
  if (window.JSZip) return Promise.resolve();
  if (!jszipPromise) {
    jszipPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "vendor/jszip.min.js";
      script.onload = resolve;
      script.onerror = () => reject(new Error("No se pudo cargar la librería de exportación."));
      document.head.appendChild(script);
    });
  }
  return jszipPromise;
}
function sanitizeFileName(name) {
  const clean = (name || "").replace(/[\\/:*?"<>|]+/g, "-").trim();
  return clean || "sin-nombre";
}
function csvEscape(value) {
  const s = String(value ?? "");
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function extensionFor(blob) {
  if (blob.type === "image/png") return "png";
  if (blob.type === "image/webp") return "webp";
  return "jpg";
}
async function buildExportZip(photos) {
  await loadJSZip();
  const zip = new JSZip();
  const usedNames = new Map();
  const rows = [["Nombre", "Carpeta", "Nota de la foto", "Nota de la carpeta", "Fecha"]];
  const entries = [];
  for (const photo of photos) {
    const pathNames = folderPath(photo.folderId);
    const folderNote = folderById(photo.folderId)?.note || "";
    const dir = pathNames.map(sanitizeFileName).join("/") || "General";
    const used = usedNames.get(dir) || new Set();
    const base = sanitizeFileName(photo.name);
    const ext = extensionFor(photo.blob);
    let fileName = `${base}.${ext}`;
    let i = 2;
    while (used.has(fileName)) { fileName = `${base} (${i}).${ext}`; i++; }
    used.add(fileName); usedNames.set(dir, used);
    zip.file(`${dir}/${fileName}`, photo.blob);
    rows.push([photo.name, pathNames.join(" / "), photo.note || "", folderNote, formatDate(photo.createdAt)]);
    entries.push({ archivo: `${dir}/${fileName}`, nombre: photo.name, carpeta: pathNames, notaFoto: photo.note || "", notaCarpeta: folderNote, fecha: photo.createdAt, marcas: (photo.marks || []).length });
  }
  // Lo mismo que registro.csv pero legible por programas (pensado para la app de
  // informes): rutas dentro del zip, notas y fecha ISO, sin depender de ; ni comillas.
  zip.file("registro.json", JSON.stringify({ app: "releva-foto", exportado: new Date().toISOString(), fotos: entries }, null, 1));
  const csv = rows.map((row) => row.map(csvEscape).join(";")).join("\r\n");
  zip.file("registro.csv", "﻿" + csv);
  // La nota de carpeta también va como archivo suelto dentro de su propia carpeta:
  // al abrir el zip queda a la vista sin tener que ir al CSV.
  const exported = new Set(photos.map((photo) => photo.folderId));
  for (const folderId of exported) {
    const folder = folderById(folderId);
    if (!folder || !folder.note) continue;
    const dir = folderPath(folderId).map(sanitizeFileName).join("/");
    zip.file(`${dir}/_nota.txt`, "﻿" + folder.note);
  }
  return zip.generateAsync({ type: "blob", compression: "STORE" });
}
async function shareOrDownload(blob, fileName) {
  const file = new File([blob], fileName, { type: "application/zip" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: fileName }); return true; }
    catch (error) { if (error && error.name === "AbortError") return false; }
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = fileName;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return true;
}
function renderExportFolderList() {
  $("#exportFolderList").innerHTML = orderedFolders()
    .map(({ folder, depth }) => {
      const own = photosIn(folder.id).length;
      const total = countPhotosRecursive(folder.id);
      const label = total === own ? `${own} ${own === 1 ? "foto" : "fotos"}` : `${own} + ${total - own} en subcarpetas`;
      return `<li><label><input type="checkbox" value="${esc(folder.id)}" checked> ${indent(depth)}${esc(folder.name)} <small>${label}</small></label></li>`;
    })
    .join("");
}
// Tildar una carpeta arrastra a todas sus subcarpetas. Antes había que tildarlas una
// por una: al exportar una carpeta con subcarpetas adentro salía sólo el primer nivel
// y parecía que faltaban fotos.
$("#exportFolderList").addEventListener("change", (event) => {
  const box = event.target.closest("input[type=checkbox]");
  if (!box) return;
  const affected = new Set(descendantIds(box.value));
  if (!affected.size) return;
  [...$("#exportFolderList").querySelectorAll("input[type=checkbox]")].forEach((other) => {
    if (affected.has(other.value)) other.checked = box.checked;
  });
});
function photosUnder(folderIds) {
  const all = new Set(folderIds.flatMap((id) => [id, ...descendantIds(id)]));
  return state.photos.filter((photo) => all.has(photo.folderId)).sort(bySequence);
}
async function runExport(photos, scopeName) {
  const button = $("#exportButton");
  button.disabled = true;
  toast(`Preparando ${photos.length} ${photos.length === 1 ? "foto" : "fotos"}...`, true);
  try {
    const blob = await buildExportZip(photos);
    const stamp = new Date().toISOString().slice(0, 10);
    await shareOrDownload(blob, `releva-foto_${scopeName}_${stamp}.zip`);
    toast(`${photos.length} ${photos.length === 1 ? "foto exportada" : "fotos exportadas"}`);
  } catch (error) {
    console.error(error);
    showError("No se pudo generar la exportación.");
  } finally {
    button.disabled = false;
  }
}
// Exporta las carpetas dadas **con todo su contenido anidado**, sin pasar por el
// diálogo: es el camino directo desde el menú ⋮ y desde la barra de selección.
async function exportFolders(ids) {
  if (!ids.length) return;
  const photos = photosUnder(ids);
  if (!photos.length) { showError("Esa selección no tiene fotos para exportar."); return; }
  const scope = ids.length === 1 ? sanitizeFileName(folderById(ids[0])?.name) : "seleccion";
  if (state.folderSelectMode) exitFolderSelectMode();
  await runExport(photos, scope);
}
$("#exportButton").onclick = () => {
  if (!state.photos.length) { showError("Todavía no hay fotos para exportar."); return; }
  renderExportFolderList();
  $("#exportDialog").showModal();
};
function setAllExportChecks(checked) { [...$("#exportFolderList").querySelectorAll("input[type=checkbox]")].forEach((box) => box.checked = checked); }
$("#exportSelectAll").onclick = () => setAllExportChecks(true);
$("#exportDeselectAll").onclick = () => setAllExportChecks(false);
$("#confirmExport").onclick = async () => {
  const checkboxes = [...$("#exportFolderList").querySelectorAll("input[type=checkbox]")];
  const selectedIds = checkboxes.filter((box) => box.checked).map((box) => box.value);
  if (!selectedIds.length) { showError("Seleccioná al menos una carpeta."); return; }
  const photos = state.photos.filter((photo) => selectedIds.includes(photo.folderId)).sort(bySequence);
  if (!photos.length) { showError("No hay fotos para exportar en esa selección."); return; }
  $("#exportDialog").close();
  const scopeName = selectedIds.length === state.folders.length ? "todo" : selectedIds.length === 1 ? sanitizeFileName(folderById(selectedIds[0])?.name) : "seleccion";
  await runExport(photos, scopeName);
};

// --- Copia de seguridad restaurable ---
// La exportación común sirve para entregar el trabajo, pero no se puede volver a
// cargar: si se rompe o se cambia el teléfono, o se borran los datos de Chrome, se
// pierden notas, marcas editables y estructura. La copia guarda todo tal cual está en
// IndexedDB (respaldo.json + las fotos) y se restaura sumando, sin pisar nada.
const BACKUP_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
function renderBackupStatus() {
  const node = $("#backupStatus");
  if (!node) return;
  const days = state.lastBackup ? Math.floor((Date.now() - new Date(state.lastBackup)) / DAY_MS) : null;
  node.textContent = days === null ? "Sin copia de seguridad" : days === 0 ? "Copia de seguridad: hoy" : `Copia de seguridad: hace ${days} ${days === 1 ? "día" : "días"}`;
  node.classList.toggle("warn", state.photos.length > 0 && (days === null || days >= 7));
}
async function createBackup() {
  if (!state.photos.length && !state.folders.length) { showError("Todavía no hay nada para respaldar."); return; }
  $("#backupDialog").close();
  toast(`Preparando copia de ${state.photos.length} ${state.photos.length === 1 ? "foto" : "fotos"}...`, true);
  try {
    await loadJSZip();
    const zip = new JSZip();
    const photos = state.photos.map((photo) => {
      const file = `fotos/${photo.id}.${extensionFor(photo.blob)}`;
      zip.file(file, photo.blob);
      const entry = { id: photo.id, name: photo.name, folderId: photo.folderId, note: photo.note || "", createdAt: photo.createdAt, seq: photo.seq, file, type: photo.blob.type || "image/jpeg" };
      if (photo.marks) entry.marks = photo.marks;
      if (photo.originalBlob) {
        entry.original = `originales/${photo.id}.${extensionFor(photo.originalBlob)}`;
        entry.originalType = photo.originalBlob.type || "image/jpeg";
        zip.file(entry.original, photo.originalBlob);
      }
      return entry;
    });
    zip.file("respaldo.json", JSON.stringify({ app: "releva-foto", version: BACKUP_VERSION, createdAt: new Date().toISOString(), folders: state.folders, photos }, null, 1));
    const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
    const stamp = new Date().toISOString().slice(0, 10);
    const done = await shareOrDownload(blob, `releva-foto_respaldo_${stamp}.zip`);
    if (!done) { toast("Copia cancelada"); return; }
    state.lastBackup = new Date().toISOString();
    await idbSetMeta("lastBackup", state.lastBackup);
    renderBackupStatus();
    toast("Copia de seguridad lista. Guardala fuera del teléfono (Drive, PC).");
  } catch (error) {
    console.error(error);
    showError("No se pudo generar la copia de seguridad.");
  }
}
async function restoreBackup(file) {
  try {
    await loadJSZip();
    const zip = await JSZip.loadAsync(file);
    const manifest = zip.file("respaldo.json");
    if (!manifest) { showError("Ese archivo no es una copia de seguridad de Releva Foto. Las exportaciones comunes no se pueden restaurar."); return; }
    const data = JSON.parse(await manifest.async("string"));
    if (data.app !== "releva-foto" || !Array.isArray(data.folders) || !Array.isArray(data.photos)) { showError("La copia de seguridad está dañada o es de otra app."); return; }
    const knownFolders = new Set(state.folders.map((folder) => folder.id));
    const knownPhotos = new Set(state.photos.map((photo) => photo.id));
    const newFolders = data.folders.filter((folder) => folder && folder.id && !knownFolders.has(folder.id));
    const newPhotos = data.photos.filter((photo) => photo && photo.id && !knownPhotos.has(photo.id));
    if (!newFolders.length && !newPhotos.length) { toast("Todo lo de esa copia ya está en el teléfono"); return; }
    const message = `Se van a agregar ${newFolders.length} ${newFolders.length === 1 ? "carpeta" : "carpetas"} y ${newPhotos.length} ${newPhotos.length === 1 ? "foto" : "fotos"}. Lo que ya tenés en el teléfono no se modifica.`;
    if (!(await askConfirm("Restaurar copia", message, "Restaurar"))) return;
    newFolders.forEach((folder) => state.folders.push({ ...folder }));
    const allIds = new Set(state.folders.map((folder) => folder.id));
    state.folders.forEach((folder) => { if (folder.parentId && !allIds.has(folder.parentId)) folder.parentId = null; });
    await saveFolders();
    let saved = 0;
    for (const entry of newPhotos) {
      toast(`Restaurando ${saved + 1} de ${newPhotos.length}...`, true);
      const source = zip.file(entry.file);
      if (!source) continue;
      const photo = { id: entry.id, name: entry.name, folderId: allIds.has(entry.folderId) ? entry.folderId : null, note: entry.note || "", createdAt: entry.createdAt, seq: entry.seq };
      photo.blob = new Blob([await source.async("arraybuffer")], { type: entry.type || "image/jpeg" });
      const original = entry.original && zip.file(entry.original);
      if (original) photo.originalBlob = new Blob([await original.async("arraybuffer")], { type: entry.originalType || "image/jpeg" });
      if (entry.marks) photo.marks = entry.marks;
      await idbPutPhoto(photo);
      state.photos.push(photo);
      saved++;
    }
    await rescueOrphanPhotos();
    goHome();
    backfillThumbs();
    toast(`Copia restaurada: ${saved} ${saved === 1 ? "foto" : "fotos"}`);
  } catch (error) {
    console.error(error);
    showError("No se pudo restaurar la copia. Si el teléfono está con poco espacio, liberá lugar y probá de nuevo.");
  }
}
$("#backupButton").onclick = () => { renderBackupStatus(); $("#backupDialogStatus").textContent = $("#backupStatus").textContent; $("#backupDialog").showModal(); };
$("#backupCreate").onclick = createBackup;
$("#backupRestore").onclick = () => { $("#backupDialog").close(); $("#backupInput").click(); };
$("#backupInput").onchange = (event) => { const file = event.target.files[0]; event.target.value = ""; if (file) restoreBackup(file); };

// --- Dictado por voz ---
// Para no anotar en papel lo que se va viendo: en la cámara, el micrófono dicta la
// nota de la última foto sacada; en las ventanas de nota, agrega al texto. Usa el
// reconocimiento de voz de Chrome. Por defecto Chrome manda el audio a sus servidores
// (sin señal no funciona); si el teléfono tiene el paquete de español descargado se
// usa el reconocimiento en el dispositivo, que anda sin conexión.
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
const DICTATION_LANGS = ["es-AR", "es-US", "es-ES"];
const dictation = { rec: null, localLang: null, installable: null, installAsked: false };
// Se averigua al iniciar (no al tocar el micrófono) para no perder el gesto del
// usuario con un await antes de start().
async function detectLocalDictation() {
  if (!Recognition || typeof Recognition.available !== "function") return;
  for (const lang of DICTATION_LANGS) {
    try {
      const status = await Recognition.available({ langs: [lang], processLocally: true });
      if (status === "available") { dictation.localLang = lang; return; }
      if ((status === "downloadable" || status === "downloading") && !dictation.installable) dictation.installable = lang;
    } catch (error) { console.warn("No se pudo consultar el dictado sin conexión:", error); return; }
  }
}
// La primera vez que se dicta con señal, se pide en segundo plano el paquete para
// dictar sin conexión. Lo maneja Chrome; si no puede, se sigue dictando con internet.
function maybeInstallLocalDictation() {
  if (dictation.localLang || !dictation.installable || dictation.installAsked || typeof Recognition.install !== "function") return;
  dictation.installAsked = true;
  Recognition.install({ langs: [dictation.installable], processLocally: true })
    .then((ok) => { if (ok) dictation.localLang = dictation.installable; })
    .catch((error) => console.warn("No se pudo instalar el dictado sin conexión:", error));
}
function tidyDictation(text) {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean ? clean[0].toLocaleUpperCase("es") + clean.slice(1) : "";
}
const DICTATION_ERRORS = {
  network: "Sin conexión no se puede dictar en este teléfono. Escribí la nota o probá de nuevo con señal.",
  "not-allowed": "Chrome no tiene permiso para usar el micrófono. Habilitalo en los permisos del sitio (candado de la barra de direcciones).",
  "service-not-allowed": "El dictado no está habilitado en este navegador.",
  "audio-capture": "No se pudo usar el micrófono. Revisá que ninguna otra app lo esté usando.",
  "language-not-supported": "El dictado en español no está disponible en este teléfono.",
};
// Una frase por toque (continuous=false): en Chrome Android el modo continuo duplica
// resultados. Para seguir, se vuelve a tocar y se agrega a lo anterior.
function startDictation({ onInterim, onFinal, onDone }) {
  stopDictation(true);
  const rec = new Recognition();
  rec.lang = dictation.localLang || DICTATION_LANGS[0];
  if (dictation.localLang) rec.processLocally = true;
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  let finalText = "", errorCode = null;
  rec.onresult = (event) => {
    let interim = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (result.isFinal) finalText += result[0].transcript; else interim += result[0].transcript;
    }
    if (onInterim) onInterim(tidyDictation(finalText + " " + interim));
  };
  rec.onerror = (event) => { errorCode = event.error; };
  rec.onend = () => {
    if (dictation.rec === rec) dictation.rec = null;
    const text = tidyDictation(finalText);
    if (text) { onFinal(text); if (!dictation.localLang) maybeInstallLocalDictation(); }
    else if (errorCode === "no-speech" || (!errorCode && !rec._aborted)) toast("No se escuchó nada. Tocá el micrófono y hablá.");
    else if (errorCode && errorCode !== "aborted") showError(DICTATION_ERRORS[errorCode] || "No se pudo usar el dictado.");
    if (onDone) onDone();
  };
  dictation.rec = rec;
  try { rec.start(); }
  catch (error) { console.error(error); dictation.rec = null; showError("No se pudo iniciar el dictado."); if (onDone) onDone(); }
}
// abort=true descarta lo que se estaba dictando (se cerró la ventana); sin abort,
// stop() deja que llegue el resultado final y se guarde.
function stopDictation(abort) {
  const rec = dictation.rec;
  if (!rec) return;
  if (abort) { rec._aborted = true; rec.abort(); } else rec.stop();
}

// En la cámara: la nota va a la última foto de esta ráfaga, fijada al empezar a
// hablar (si se saca otra foto mientras se dicta, la nota no salta a esa).
async function toggleCameraDictation() {
  if (dictation.rec) { stopDictation(false); return; }
  if (state.pendingShots) await saveChain;
  const target = state.burst[state.burst.length - 1];
  if (!target) { toast("Sacá una foto primero: la nota se agrega a la última foto."); return; }
  const button = $("#cameraMic"), bubble = $("#cameraDictation");
  button.classList.add("listening");
  bubble.hidden = false;
  bubble.textContent = `Nota para ${target.name}: escuchando...`;
  startDictation({
    onInterim: (text) => { bubble.textContent = text ? `${target.name}: ${text}` : `Nota para ${target.name}: escuchando...`; },
    onFinal: async (text) => {
      target.note = target.note ? `${target.note}. ${text}` : text;
      try { await idbPutPhoto(target); renderBurst(); toast(`Nota guardada en ${target.name}`); }
      catch (error) { console.error(error); showError("No se pudo guardar la nota."); }
    },
    onDone: () => { button.classList.remove("listening"); bubble.hidden = true; },
  });
}
// En las ventanas de nota: agrega lo dictado al final del texto.
function dictateInto(textarea, button, live) {
  if (dictation.rec) { stopDictation(false); return; }
  button.classList.add("listening");
  live.hidden = false;
  live.textContent = "Escuchando...";
  startDictation({
    onInterim: (text) => { live.textContent = text || "Escuchando..."; },
    onFinal: (text) => {
      const current = textarea.value.trim();
      textarea.value = current ? `${current}${/[.!?]$/.test(current) ? "" : "."} ${text}` : text;
      textarea.dispatchEvent(new Event("input"));
    },
    onDone: () => { button.classList.remove("listening"); live.hidden = true; },
  });
}
if (Recognition) {
  detectLocalDictation();
  $("#cameraMic").hidden = false;
  $("#cameraMic").onclick = toggleCameraDictation;
  document.querySelectorAll("[data-dictate]").forEach((button) => {
    button.hidden = false;
    const textarea = $("#" + button.dataset.dictate);
    const live = $("#" + button.dataset.dictate + "Live");
    button.onclick = () => dictateInto(textarea, button, live);
    // Cerrar la ventana corta el dictado sin agregar nada.
    textarea.closest("dialog").addEventListener("close", () => stopDictation(true));
  });
}

// --- Atrás del sistema (Android): sin usar la History API, cualquier pantalla
// superpuesta (foto, cámara, editor de marcado, un diálogo, una subcarpeta) no deja
// rastro en el historial del navegador — el gesto/botón atrás del sistema no tiene
// nada que deshacer y cierra la PWA entera en vez de retroceder un paso adentro de la
// app. Solución: cada nivel "hacia adentro" empuja una entrada de historial (misma
// URL, sólo para tener algo que consumir); un único listener de popstate cierra lo
// que corresponda según qué esté abierto en ese momento — sin importar si el gesto
// vino del sistema o de un botón propio (X, Cancelar, subir de carpeta), porque los
// botones propios pasan por requestBack() en vez de cerrar directo. No cubre el modo
// de selección múltiple (mantener presionada una carpeta/foto) — queda para otra
// sesión si hace falta.
let backDepth = 0;
let suppressNextPop = false;
function pushBackLayer() { backDepth++; history.pushState({ backDepth }, ""); }
// Sin entradas propias en el historial (backDepth 0) history.back() no tiene nada que
// consumir y la flecha de volver quedaba muerta: se cierra la capa directamente.
function requestBack() { if (backDepth > 0) history.back(); else closeTopLayer(); }
// Hay caminos que muestran una carpeta sin haber empujado su entrada de historial
// (crear una carpeta desde el inicio, volver de la cámara o del visor abiertos desde
// el inicio o la búsqueda). Ahí el atrás del sistema cerraba la app entera y la
// flecha no respondía. Dentro de una carpeta siempre tiene que haber algo para
// consumir; si hay un history.back() en vuelo (suppressNextPop), se espera a que
// llegue su popstate, que vuelve a llamar acá.
function ensureFolderLayer() {
  if (backDepth === 0 && !suppressNextPop && $("#folderView").classList.contains("active")) pushBackLayer();
}
let closingDialogFromHistory = false;
function closeTopLayer() {
  const openDialog = [...document.querySelectorAll("dialog[open]")].pop();
  if (openDialog) { closingDialogFromHistory = true; openDialog.close(); return; }
  // La selección múltiple se abre por encima de la pantalla que la originó, así que
  // el atrás tiene que salir de la selección antes de tocar esa pantalla.
  if (state.folderSelectMode) { closingSelectionFromHistory = true; exitFolderSelectMode(); return; }
  if (state.photoSelectMode) { closingSelectionFromHistory = true; exitPhotoSelectMode(); return; }
  if (!$("#cameraOverlay").hidden) { finishCamera(); return; }
  if ($("#editorView").classList.contains("active")) { if (state.editorPhoto) openDetail(state.editorPhoto.id, { reopen: true }); else backToFolderOrHome(); return; }
  if ($("#detailView").classList.contains("active")) { backToFolderOrHome(); return; }
  if (state.activeFolderId) goUpFromFolder();
}
document.addEventListener("keydown", (event) => {
  if (!$("#detailView").classList.contains("active") || document.querySelector("dialog[open]")) return;
  if (event.key === "ArrowRight") stepDetail(1);
  if (event.key === "ArrowLeft") stepDetail(-1);
});
window.addEventListener("popstate", (event) => {
  const newDepth = (event.state && event.state.backDepth) || 0;
  if (suppressNextPop) { suppressNextPop = false; backDepth = newDepth; ensureFolderLayer(); return; }
  if (newDepth < backDepth) { backDepth = newDepth; closeTopLayer(); } else { backDepth = newDepth; }
  ensureFolderLayer();
});
// Genérico para los ~10 <dialog> de la app: no hace falta tocar cada showModal()/
// close() individual, sólo mirar cuándo cambia su atributo "open". Cuando el diálogo
// se cierra por su cuenta (Cancelar, Escape, Guardar) la UI ya quedó cerrada — sólo
// hay que sincronizar el contador hacia atrás, no pedirle a closeTopLayer() que
// cierre "otra cosa" por encima (por eso es suppressNextPop, no requestBack()).
document.querySelectorAll("dialog").forEach((dialog) => {
  new MutationObserver(() => {
    if (dialog.open) { pushBackLayer(); return; }
    if (closingDialogFromHistory) { closingDialogFromHistory = false; return; }
    if (backDepth > 0) { suppressNextPop = true; history.back(); }
  }).observe(dialog, { attributes: true, attributeFilter: ["open"] });
});

// --- Protección del almacenamiento ---
// Por defecto el almacenamiento del navegador es "best-effort": si el teléfono se
// queda sin espacio, Chrome puede borrar los datos de la app sin avisar, y acá las
// fotos no existen en ningún otro lado. persist() le pide que no los toque (Chrome lo
// concede solo, sin cartel, a las PWA instaladas o muy usadas).
async function protectStorage() {
  if (!navigator.storage || !navigator.storage.persist) return;
  try { if (!(await navigator.storage.persisted())) await navigator.storage.persist(); }
  catch (error) { console.warn("No se pudo pedir almacenamiento persistente:", error); }
}
function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0).replace(".", ",")} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1).replace(".", ",")} GB`;
}
async function renderStorageInfo() {
  const node = $("#storageInfo");
  if (!node || !navigator.storage || !navigator.storage.estimate) return;
  try {
    const { usage = 0 } = await navigator.storage.estimate();
    const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : true;
    node.textContent = `${formatBytes(usage)} en este teléfono${persisted ? "" : " · sin protección contra borrado"}`;
    node.classList.toggle("warn", !persisted);
  } catch (error) { console.warn(error); }
}

(async function init() {
  await loadAll();
  renderHome();
  await protectStorage();
  renderStorageInfo();
  backfillThumbs();
})();
// Aviso de versión nueva: el service worker sirve todo desde la caché, así que una
// actualización solo se ve al recargar. Cuando se instala una versión nueva (y no es
// la primera instalación) se ofrece recargar, y al volver a la app se busca si hay.
if ("serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register("sw.js").then((registration) => {
    registration.addEventListener("updatefound", () => {
      const worker = registration.installing;
      if (!worker || !hadController) return;
      worker.addEventListener("statechange", () => {
        if (worker.state !== "activated") return;
        toast("Hay una versión nueva de la app", true, { label: "Actualizar", run: async () => { await flushPendingDeletes(); location.reload(); } });
      });
    });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") registration.update().catch(() => {}); });
  }).catch(() => {});
}
