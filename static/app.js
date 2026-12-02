"use strict";

/* ===================== Utilidades ===================== */
const $ = (id) => document.getElementById(id);

// Crea elementos con textContent (nunca innerHTML con datos del usuario => sin XSS)
function el(tag, props = {}, ...hijos) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  e.append(...hijos);
  return e;
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    method: opts.method || "GET",
    headers: opts.form ? {} : { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: opts.form || (opts.body ? JSON.stringify(opts.body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Si te suspenden con la app abierta, el servidor cierra la sesion: se avisa y se vuelve al inicio
    if (res.status === 403 && /suspendida/i.test(data.error || "") && !$("vista-app").hidden) {
      alert(data.error);
      location.reload();
    }
    throw new Error(data.error || "Error de servidor");
  }
  return data;
}

function mostrarError(id, e) { $(id).textContent = e ? e.message : ""; }

// Las fechas del servidor vienen en UTC sin "Z": se agrega para mostrarlas en hora local
const fecha = (s) => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : s + "Z").toLocaleString();

// Avatar con iniciales y color estable segun el nombre.
// translate="no": evita que el traductor del navegador cambie las iniciales (p. ej. "DC" -> "corriente continua").
function avatar(nombre, peq = false, foto = null, grande = false) {
  const tam = (peq ? " peq" : "") + (grande ? " grande" : "");
  if (foto) return el("img", { class: "avatar" + tam, src: `/api/imagenes/${foto}`, alt: nombre, loading: "lazy", decoding: "async" });
  const ini = (nombre || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
  let h = 0;
  for (const c of nombre || "") h = (h * 31 + c.charCodeAt(0)) % 360;
  return el("span", { class: "avatar notranslate" + tam, translate: "no", style: `background:hsl(${h} 45% 38%)` }, ini);
}

// Reduce las fotos ANTES de subirlas (una foto de celular de 3 MB queda en ~200 KB)
async function reducirImagen(f, maxLado = 1280, calidad = 0.85) {
  if (!/^image\/(jpeg|png|webp)$/.test(f.type)) return f;     // los GIF se dejan (pueden ser animados)
  try {
    const bmp = await createImageBitmap(f);
    const k = Math.min(1, maxLado / Math.max(bmp.width, bmp.height));
    if (k === 1 && f.size < 300 * 1024) { bmp.close?.(); return f; }
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);   // PNG transparente -> fondo blanco
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    const blob = await new Promise((ok) => c.toBlob(ok, "image/jpeg", calidad));
    return blob && blob.size < f.size ? new File([blob], "foto.jpg", { type: "image/jpeg" }) : f;
  } catch { return f; }
}

// Reduce y sube una imagen; devuelve su id
async function subirImagen(f, maxLado = 1280) {
  const fd = new FormData();
  fd.append("imagen", await reducirImagen(f, maxLado));
  return (await api("/api/imagenes", { method: "POST", form: fd })).id;
}

// Ventana flotante generica (nueva historia, visor de historias, reportes, SMarket). Devuelve la funcion para cerrarla.
function abrirModal(contenido, alCerrar) {
  const fondo = el("div", { class: "modal" });
  const tecla = (ev) => { if (ev.key === "Escape") cerrar(); };
  const cerrar = () => {
    document.removeEventListener("keydown", tecla);
    fondo.remove();
    if (alCerrar) alCerrar();
  };
  fondo.addEventListener("click", (ev) => { if (ev.target === fondo) cerrar(); });
  document.addEventListener("keydown", tecla);
  fondo.append(contenido);
  document.body.append(fondo);
  return cerrar;
}

/* ===================== Menu flotante de opciones (lista de chats y cabecera del chat) ===================== */
// Se dibuja en <body> con position:fixed para que ningun contenedor con scroll lo recorte.
function cerrarMenusChat() { document.querySelectorAll(".chat-menu").forEach((m) => m.remove()); }
window.addEventListener("scroll", cerrarMenusChat, { passive: true });
window.addEventListener("resize", cerrarMenusChat);

// opciones: [[texto, funcion, clase opcional], ...]
function menuFlotante(boton, opciones) {
  const previo = document.querySelector(".chat-menu");
  cerrarMenusChat();
  if (previo && previo._boton === boton) return;            // segundo clic en el mismo boton: solo cierra
  const menu = el("div", { class: "chat-menu", role: "menu" },
    ...opciones.map(([txt, fn, clase]) => el("button", { type: "button", role: "menuitem", class: clase || "",
      onclick: () => { cerrarMenusChat(); fn(); } }, txt)));
  menu._boton = boton;
  document.body.append(menu);
  const r = boton.getBoundingClientRect();
  const w = menu.offsetWidth, h = menu.offsetHeight;
  const izq = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
  const arriba = r.bottom + 4 + h > window.innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4;
  menu.style.left = izq + "px";
  menu.style.top = arriba + "px";
}

/* ===================== Tamaño de letra (Configuracion) ===================== */
const FUENTE_MIN = 12, FUENTE_MAX = 24, FUENTE_DEF = 16;
let fuentePx = FUENTE_DEF;
try {
  const guardado = Number(localStorage.getItem("fuentePx"));
  if (guardado >= FUENTE_MIN && guardado <= FUENTE_MAX) fuentePx = guardado;
} catch { /* localStorage no disponible: se usa el tamaño por defecto */ }

function aplicarFuente(px) {
  fuentePx = px;
  document.documentElement.style.fontSize = px + "px";
  try { localStorage.setItem("fuentePx", String(px)); } catch { /* ignorar */ }
}
document.documentElement.style.fontSize = fuentePx + "px";

/* ===================== Tema claro / oscuro (Configuracion) ===================== */
const TEMAS = ["claro", "oscuro", "auto"];
let temaPref = "auto";
try {
  const t = localStorage.getItem("tema");
  if (TEMAS.includes(t)) temaPref = t;
} catch { /* localStorage no disponible */ }
const mqOscuro = window.matchMedia("(prefers-color-scheme: dark)");

function aplicarTema(pref = temaPref) {
  temaPref = pref;
  const oscuro = pref === "oscuro" || (pref === "auto" && mqOscuro.matches);
  document.documentElement.dataset.tema = oscuro ? "oscuro" : "claro";
  try { localStorage.setItem("tema", pref); } catch { /* ignorar */ }
}
mqOscuro.addEventListener("change", () => { if (temaPref === "auto") aplicarTema(); });
aplicarTema();

// Alternar entre iniciar sesion y crear cuenta
function mostrarForm(registro) {
  $("form-login").hidden = registro;
  $("form-registro").hidden = !registro;
  $("seg-login").classList.toggle("activo", !registro);
  $("seg-registro").classList.toggle("activo", registro);
  mostrarError("msg-auth", null);
}
$("seg-login").addEventListener("click", () => mostrarForm(false));
$("seg-registro").addEventListener("click", () => mostrarForm(true));

/* ===================== Autenticacion ===================== */
function llenarEscuelas(raiz, sel = $("sel-escuela")) {
  for (const area of raiz.hijos) {
    for (const fac of area.hijos) {
      const grupo = el("optgroup", { label: `${area.nombre} · ${fac.nombre}` });
      for (const esc of fac.hijos) grupo.append(el("option", { value: esc.id }, esc.nombre));
      sel.append(grupo);
    }
  }
}
let arbolCache = null;
const arbolUnidades = async () => arbolCache || (arbolCache = await api("/api/unidades-publicas"));
async function iniciar() {
  try {
    const u = await api("/api/me");
    entrarApp(u);
  } catch {
    $("vista-auth").hidden = false;
    $("vista-app").hidden = true;
    try { llenarEscuelas(await arbolUnidades());  } catch (e) { mostrarError("msg-auth", e); }
  }
}

function entrarApp(u) {
  $("vista-auth").hidden = true;
  $("vista-app").hidden = false;
  pintarChip(u);
  miId = u.id;
  // Entrada base del historial: "atras" desde aqui sale de la app. Si recargas en #perfil, vuelves a #perfil.
  const inicial = location.hash.slice(1);
  const tab = CARGADORES[inicial] && inicial !== "buscar" ? inicial : "muro";
  history.replaceState({ tab }, "", "#" + tab);
  irA(tab, true, false).catch((e) => mostrarError("msg-app", e));
  if (!badgeIniciado) { badgeIniciado = true; actualizarBadge(); setInterval(actualizarBadge, 20000); }
}

// Arriba a la derecha solo se muestra el primer nombre (sin facultad)
function pintarChip(u) {
  $("yo").replaceChildren(avatar(u.nombres, true, u.foto), el("span", {}, u.nombres.split(" ")[0]));
}
$("yo").addEventListener("click", () => irA("perfil").catch((e) => mostrarError("msg-app", e)));

$("form-login").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = Object.fromEntries(new FormData(ev.target));
  try { await api("/api/login", { method: "POST", body: f }); iniciar(); }
  catch (e) { mostrarError("msg-auth", e); }
});

$("form-registro").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = Object.fromEntries(new FormData(ev.target));
  try { await api("/api/registro", { method: "POST", body: f }); iniciar(); }
  catch (e) { mostrarError("msg-auth", e); }
});

$("btn-logout").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" });
  location.reload();
});

/* ===================== Navegacion (menu izquierdo + historial del navegador) ===================== */
let tabActual = "muro";
let miId = null;   // id de mi cuenta (se llena al entrar)
const CARGADORES = { muro: cargarPosts, buscar: async () => {}, amigos: cargarAmigos, mensajes: cargarMensajes, grupos: listarGrupos, market: cargarMarket, perfil: cargarPerfil, config: cargarConfig };

// Marca una opcion del menu. tab = null => ninguna queda marcada (ej. al ver el muro de otra persona)
function marcarMenu(tab) {
  document.querySelectorAll(".menu button").forEach((x) => x.classList.toggle("activo", x.dataset.tab === tab));
}

// empujar = true: guarda la seccion en el historial (para que "atras" vuelva a la anterior de la app)
async function irA(tab, cargar = true, empujar = true) {
  detenerSondeo();
  cerrarMenusChat();
  tabActual = tab;
  const est = history.state || {};
  if (empujar && !(est.tab === tab && !est.id)) history.pushState({ tab }, "", "#" + tab);
  marcarMenu(tab);
  document.querySelectorAll(".contenido > section").forEach((s) => (s.hidden = s.id !== `tab-${tab}`));
  mostrarError("msg-app", null);
  $("panel-resultado").hidden = true;
  avisoReportes();
  if (cargar) await CARGADORES[tab]();
}

// Boton "atras" / "adelante" del navegador y gesto "atras" del celular
window.addEventListener("popstate", (ev) => {
  document.querySelectorAll(".modal").forEach((m) => m.click());   // cierra ventanas abiertas (historias, reportes...)
  if ($("vista-app").hidden) return;
  const s = ev.state || {};
  const tab = CARGADORES[s.tab] ? s.tab : "muro";
  const p = tab === "grupos" && s.id ? abrirGrupo(s.id, false)
    : tab === "mensajes" && s.id ? abrirMensajes(s.id, false)
    : tab === "perfil" && s.id ? abrirMuro(s.id, false)
    : irA(tab, true, false);
  p.catch((e) => mostrarError("msg-app", e));
});

document.querySelectorAll(".menu button").forEach((b) =>
  b.addEventListener("click", () => irA(b.dataset.tab).catch((e) => mostrarError("msg-app", e))));

/* ===================== Emojis, fotos y "me gusta" ===================== */
const EMOJIS = ("😀 😂 🥹 😍 🥳 😎 🤔 😅 😢 😡 🙄 😴 👍 👏 🙏 💪 🔥 ✨ 🎉 ❤️ 💙 💛 📚 ✏️ 🎓 🧠 💡 📝 ⚽ 🎵 🎮 ☕ 🍕 🌎 🇵🇪 🏛️ ✅ ❓ 🚀 👀").split(" ");

function insertar(campo, texto) {
  const i = campo.selectionStart ?? campo.value.length, j = campo.selectionEnd ?? i;
  campo.value = campo.value.slice(0, i) + texto + campo.value.slice(j);
  campo.focus();
  campo.setSelectionRange(i + texto.length, i + texto.length);
}

function botonEmoji(campo) {
  const pop = el("div", { class: "emoji-pop", hidden: "" },
    ...EMOJIS.map((e) => el("button", { type: "button", class: "emo", onclick: () => insertar(campo, e) }, e)));
  const btn = el("button", { type: "button", class: "icono-btn", title: "Emojis", "aria-label": "Insertar emoji",
    onclick: () => (pop.hidden = !pop.hidden) }, "😊");
  return el("span", { class: "emoji-wrap" }, btn, pop);
}
document.addEventListener("click", (ev) => {
  if (!ev.target.closest(".emoji-wrap")) document.querySelectorAll(".emoji-pop").forEach((p) => (p.hidden = true));
  if (!ev.target.closest(".msg-wrap")) document.querySelectorAll(".msg-menu").forEach((p) => (p.hidden = true));
  if (!ev.target.closest(".chat-menu, .chat-opc")) cerrarMenusChat();
  if (!ev.target.closest(".buscador")) $("sugerencias").hidden = true;
});

function botonLike(tipo, id, total, activo) {
  const b = el("button", { type: "button", class: "like", title: "Me gusta" });
  const pintar = (n, a) => { b.classList.toggle("activo", a); b.textContent = `${a ? "❤️" : "🤍"} ${n}`; };
  pintar(total, activo);
  b.addEventListener("click", async () => {
    try { const r = await api(`/api/likes/${tipo}/${id}`, { method: "POST" }); pintar(r.total, r.liked); }
    catch (e) { mostrarError("msg-app", e); }
  });
  return b;
}

/* ===================== Archivos adjuntos ===================== */
const MAX_ARCHIVO = 5 * 1024 * 1024, MAX_IMAGEN = 2 * 1024 * 1024;
const ACCEPT_ARCHIVOS = ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,.rar,.7z,.odt,.ods,.odp,.py,.java,.ipynb,.md,.rtf";
const fmtTam = (b) => (b < 1048576 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1048576).toFixed(1)} MB`);

function contenidoArchivo(nombre, tam) {
  return [el("span", { class: "archivo-ico" }, "📎"),
    el("span", { class: "archivo-info" }, el("strong", {}, nombre), el("small", {}, fmtTam(tam)))];
}
// Enlace de descarga (publicaciones y chat)
function chipArchivo(a) {
  return el("a", { class: "archivo", href: `/api/archivos/${a.id}`, download: a.nombre, title: "Descargar" },
    ...contenidoArchivo(a.nombre, a.tam));
}
async function subirArchivo(f) {
  const fd = new FormData();
  fd.append("archivo", f);
  return api("/api/archivos", { method: "POST", form: fd });      // { id, nombre, tam }
}

// Caja para publicar (muro, muro personal o grupo): texto + emojis + foto y/o archivo opcionales.
// alPublicar(nuevaPublicacion) recibe la publicacion ya creada (no hace falta recargar todo el muro).
function composer(grupoId, alPublicar) {
  const area = el("textarea", { maxlength: "1000",
    placeholder: grupoId ? "Comparte algo con el grupo…" : "¿Qué quieres compartir con San Marcos?" });
  const fotoIn = el("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", hidden: "" });
  const docIn = el("input", { type: "file", accept: ACCEPT_ARCHIVOS, hidden: "" });
  const vista = el("div", { class: "preview", hidden: "" });
  let img = null, doc = null;

  const pintarVista = () => {
    const partes = [];
    if (img) partes.push(el("div", { class: "item" }, el("img", { src: URL.createObjectURL(img), alt: "Vista previa" }),
      el("button", { type: "button", class: "sec mini", onclick: () => { img = null; pintarVista(); } }, "Quitar")));
    if (doc) partes.push(el("div", { class: "item" }, el("span", { class: "archivo" }, ...contenidoArchivo(doc.name, doc.size)),
      el("button", { type: "button", class: "sec mini", onclick: () => { doc = null; pintarVista(); } }, "Quitar")));
    vista.replaceChildren(...partes);
    vista.hidden = !partes.length;
  };
  const limpiar = () => { img = null; doc = null; pintarVista(); };

  fotoIn.addEventListener("change", () => {
    const f = fotoIn.files[0]; fotoIn.value = "";
    if (!f) return;
    mostrarError("msg-app", null); img = f; pintarVista();       // se reduce al subirla, no hace falta limitar aqui
  });
  docIn.addEventListener("change", () => {
    const f = docIn.files[0]; docIn.value = "";
    if (!f) return;
    if (f.size > MAX_ARCHIVO) return mostrarError("msg-app", new Error("El archivo no puede pasar de 5 MB"));
    mostrarError("msg-app", null); doc = f; pintarVista();
  });

  const pub = el("button", {}, "Publicar");
  pub.addEventListener("click", async () => {
    pub.disabled = true;
    try {
      let imagen_id = null, archivo_id = null;
      if (img) imagen_id = await subirImagen(img);
      if (doc) archivo_id = (await subirArchivo(doc)).id;
      const nuevo = await api("/api/posts", { method: "POST", body: { texto: area.value, imagen_id, archivo_id, grupo_id: grupoId } });
      area.value = "";
      limpiar();
      mostrarError("msg-app", null);
      await alPublicar(nuevo);
    } catch (e) { mostrarError("msg-app", e); }
    pub.disabled = false;
  });
  return el("div", { class: "card publicar" }, area, vista,
    el("div", { class: "barra" }, botonEmoji(area),
      el("button", { type: "button", class: "icono-btn", title: "Agregar foto", onclick: () => fotoIn.click() }, "📷 Foto"),
      el("button", { type: "button", class: "icono-btn", title: "Adjuntar archivo", onclick: () => docIn.click() }, "📎 Archivo"),
      fotoIn, docIn, el("span", { class: "espacio" }), pub));
}

/* ===================== Historias (duran 24 h) ===================== */
function nuevaHistoria(f) {
  mostrarError("msg-app", null);
  const texto = el("input", { placeholder: "Añade un texto (opcional)", maxlength: "150" });
  const msg = el("p", { class: "error", role: "alert" });
  const ok = el("button", { type: "button" }, "Compartir historia");
  const cancelar = el("button", { type: "button", class: "sec" }, "Cancelar");
  let cerrar;
  cancelar.addEventListener("click", () => cerrar());
  ok.addEventListener("click", async () => {
    ok.disabled = true;
    try {
      const id = await subirImagen(f, 1080);
      await api("/api/historias", { method: "POST", body: { imagen_id: id, texto: texto.value } });
      cerrar();
      await pintarHistorias();
    } catch (e) { msg.textContent = e.message; ok.disabled = false; }
  });
  cerrar = abrirModal(el("div", { class: "modal-caja" }, el("h2", {}, "Nueva historia"),
    el("img", { class: "historia-prev", src: URL.createObjectURL(f), alt: "Vista previa de la historia" }),
    texto, msg, el("div", { class: "barra" }, ok, cancelar)));
}

// Visor a pantalla completa: avanza solo cada 5 s; toca la derecha/izquierda para cambiar.
// Abajo: reacciones con emojis y comentarios (al escribir, la historia se detiene).
const REACCIONES = ["\u2764\ufe0f", "\u{1F602}", "\u{1F62E}", "\u{1F622}", "\u{1F44F}", "\u{1F525}"];

function verHistorias(grupos, gi) {
  let si = 0, timer = null, cerrar;
  const caja = el("div", { class: "visor" });

  const siguiente = () => {
    if (si < grupos[gi].historias.length - 1) si++;
    else if (gi < grupos.length - 1) { gi++; si = 0; }
    else return cerrar();
    mostrar();
  };
  const anterior = () => {
    if (si > 0) si--;
    else if (gi > 0) { gi--; si = 0; }
    mostrar();
  };
  const borrar = async () => {
    if (!confirm("¿Eliminar esta historia?")) return;
    try {
      await api(`/api/historias/${grupos[gi].historias[si].id}`, { method: "DELETE" });
      cerrar();
      await pintarHistorias();
    } catch (e) { mostrarError("msg-app", e); }
  };
  const pausar = () => { clearTimeout(timer); caja.classList.add("pausa"); };

  function pintarInteracciones(pie, h, d) {
    const accion = (promesa) => promesa.then((nuevo) => pintarInteracciones(pie, h, nuevo))
      .catch((e) => mostrarError("msg-app", e));

    const soyDueno = grupos[gi].mio;
    const reacciones = el("div", { class: "visor-reacc" }, ...REACCIONES.map((emo) => {
      const n = d.reacciones[emo] || 0, mia = d.mia === emo;
      // En tu propia historia solo ves cuántas reacciones recibiste (sin botones)
      if (soyDueno) return n ? el("span", { class: "reacc" }, emo, el("small", {}, String(n))) : null;
      return el("button", { type: "button", class: "reacc" + (mia ? " activa" : ""), "aria-pressed": String(mia),
        "aria-label": `Reaccionar con ${emo}`,
        onclick: () => accion(api(`/api/historias/${h.id}/reaccion`, { method: "POST", body: { emoji: emo } })) },
        emo, ...(n ? [el("small", {}, String(n))] : []));
    }).filter(Boolean));

    const lista = el("ul", { class: "visor-coment" }, ...d.comentarios.map((c) => el("li", {},
      el("strong", {}, c.autor), " ", el("span", {}, c.texto),
      ...(c.puedo_borrar ? [el("button", { type: "button", class: "x", "aria-label": "Eliminar comentario",
        onclick: () => accion(api(`/api/historias/${h.id}/comentarios/${c.id}`, { method: "DELETE" })) }, "✕")] : []))));

    const inp = el("input", { placeholder: "Escribe un comentario…", maxlength: "200", "aria-label": "Comentar historia" });
    inp.addEventListener("focus", pausar);
    const form = el("form", { class: "visor-form" }, inp, botonEmoji(inp), el("button", { type: "submit", class: "mini" }, "Enviar"));
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const texto = inp.value.trim();
      if (texto) accion(api(`/api/historias/${h.id}/comentarios`, { method: "POST", body: { texto } }));
    });
    pie.replaceChildren(reacciones, ...(d.comentarios.length ? [lista] : []), ...(soyDueno ? [] : [form]));
    lista.scrollTop = lista.scrollHeight;
  }

  function mostrar() {
    clearTimeout(timer);
    caja.classList.remove("pausa");
    const g = grupos[gi], h = g.historias[si];
    const barras = el("div", { class: "visor-barras" },
      ...g.historias.map((_, i) => el("span", { class: i < si ? "hecha" : i === si ? "actual" : "" })));
    const cab = el("div", { class: "visor-cab" }, avatar(g.autor, true, g.autor_foto),
      el("strong", {}, g.mio ? "Tu historia" : g.autor), el("small", {}, fecha(h.fecha)),
      el("span", { class: "espacio" }),
      ...(g.mio ? [el("button", { type: "button", class: "mini peligro", onclick: borrar }, "Eliminar")] : []),
      el("button", { type: "button", class: "mini sec", "aria-label": "Cerrar", onclick: () => cerrar() }, "✕"));
    const pie = el("div", { class: "visor-pie" });
    caja.replaceChildren(barras, cab,
      el("img", { class: "visor-img", src: `/api/imagenes/${h.imagen}`, alt: "Historia de " + g.autor }),
      ...(h.texto ? [el("p", { class: "visor-texto" }, h.texto)] : []),
      el("button", { type: "button", class: "visor-zona izq", "aria-label": "Anterior", onclick: anterior }),
      el("button", { type: "button", class: "visor-zona der", "aria-label": "Siguiente", onclick: siguiente }),
      pie);
    api(`/api/historias/${h.id}/interacciones`).then((d) => pintarInteracciones(pie, h, d)).catch(() => {});
    timer = setTimeout(siguiente, 5000);
  }

  cerrar = abrirModal(caja, () => clearTimeout(timer));
  mostrar();
}

async function pintarHistorias() {
  const grupos = await api("/api/historias");
  const archivo = el("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", hidden: "" });
  archivo.addEventListener("change", () => {
    const f = archivo.files[0];
    archivo.value = "";
    if (f) nuevaHistoria(f);
  });
  const crear = el("button", { type: "button", class: "historia nueva", title: "Subir una historia",
    onclick: () => archivo.click() }, el("span", { class: "historia-aro" }, "+"), el("small", {}, "Agregar"), archivo);
  const items = grupos.map((g, i) => el("button", { type: "button", class: "historia", title: g.autor,
    onclick: () => verHistorias(grupos, i) },
    el("span", { class: "historia-aro" }, avatar(g.autor, false, g.autor_foto)),
    el("small", {}, g.mio ? "Tu historia" : g.autor.split(" ")[0])));
  $("historias").replaceChildren(crear, ...items);
}

/* ===================== Muro + comentarios (ARBOL) ===================== */
const POR_PAGINA = 10;

// Lista de publicaciones con "Ver más" (paginacion por cursor).
// Devuelve cargar() (siguiente pagina) y nuevo(p) (agrega una publicacion arriba sin recargar).
function feed(cont, { grupoId = null, autorId = null, vacio = "" } = {}) {
  const lista = el("div");
  const aviso = el("p", { class: "muted vacio", hidden: "" }, vacio);
  const mas = el("button", { type: "button", class: "sec separa", hidden: "" }, "Ver más publicaciones");
  cont.replaceChildren(lista, aviso, mas);
  let ultimo = null;

  const agregar = (p, arriba = false) => {
    const card = tarjetaPost(p, () => { card.remove(); aviso.hidden = lista.children.length > 0; });
    arriba ? lista.prepend(card) : lista.append(card);
  };
  const cargar = async () => {
    mas.disabled = true;
    const q = new URLSearchParams({ limite: POR_PAGINA });
    if (grupoId) q.set("grupo", grupoId); else if (autorId) q.set("autor", autorId);
    if (ultimo) q.set("antes", ultimo);
    const r = await api("/api/posts?" + q);
    r.posts.forEach((p) => agregar(p));
    if (r.posts.length) ultimo = r.posts[r.posts.length - 1].id;
    mas.hidden = !r.hay_mas;
    mas.disabled = false;
    aviso.hidden = lista.children.length > 0;
  };
  mas.addEventListener("click", () => cargar().catch((e) => { mas.disabled = false; mostrarError("msg-app", e); }));
  return { cargar, nuevo: (p) => { agregar(p, true); aviso.hidden = true; } };
}

async function cargarPosts() {
  const f = feed($("posts"), { vacio: "Tu muro está vacío. Publica algo o agrega amigos para ver lo que comparten." });
  $("composer-muro").replaceChildren(composer(null, f.nuevo));
  await Promise.all([pintarHistorias().catch((e) => mostrarError("msg-app", e)), f.cargar()]);
}

function tarjetaPost(p, alBorrar) {
  const zona = el("div", { hidden: "" });
  const btn = el("button", { class: "sec mini" }, `💬 Comentarios (${p.n_comentarios})`);
  btn.addEventListener("click", async () => {
    zona.hidden = !zona.hidden;
    if (!zona.hidden) await pintarComentarios(p.id, zona);
  });

  // Solo el autor ve el boton de eliminar
  const extra = [];
  if (p.mio) {
    const borrar = el("button", { type: "button", class: "mini peligro", title: "Eliminar publicación" }, "🗑 Eliminar");
    borrar.addEventListener("click", async () => {
      if (!confirm("¿Eliminar esta publicación? También se borrarán sus comentarios.")) return;
      borrar.disabled = true;
      try {
        await api(`/api/posts/${p.id}`, { method: "DELETE" });
        mostrarError("msg-app", null);
        await alBorrar();
      } catch (e) { borrar.disabled = false; mostrarError("msg-app", e); }
    });
    extra.push(el("span", { class: "espacio" }), borrar);
  }

  return el("div", { class: "card" },
    el("div", { class: "autor" }, avatar(p.autor, false, p.autor_foto),
      el("div", {}, el("button", { type: "button", class: "nombre-link", title: "Ver muro",
        onclick: () => abrirMuro(p.autor_id) }, p.autor), el("span", { class: "muted" }, fecha(p.fecha)))),
    ...(p.texto ? [el("p", { class: "texto" }, p.texto)] : []),
    ...(p.imagen ? [el("img", { class: "foto", src: `/api/imagenes/${p.imagen}`, alt: "Imagen publicada", loading: "lazy", decoding: "async" })] : []),
    ...(p.archivo ? [chipArchivo(p.archivo)] : []),
    el("div", { class: "acciones" }, botonLike("post", p.id, p.likes, p.yo_like), btn, ...extra), zona);
}

// Descarga el arbol y lo recorre en DFS (preorden) con renderNodo
async function pintarComentarios(postId, zona) {
  const arbol = await api(`/api/posts/${postId}/comentarios`);
  const ul = el("ul", { class: "comentarios" });
  ul.append(...arbol.map((n) => renderNodo(n, 0, postId, zona)));
  zona.replaceChildren(ul, formRespuesta(postId, null, zona));
}

function renderNodo(nodo, profundidad, postId, zona) {
  const li = el("li", { class: "comentario" });
  const cuerpo = el("div", {},
    el("div", { class: "autor" }, avatar(nodo.autor, true, nodo.autor_foto),
      el("button", { type: "button", class: "nombre-link", onclick: () => abrirMuro(nodo.autor_id) }, nodo.autor),
      el("span", { class: "meta" }, fecha(nodo.fecha))),
    el("p", { class: "texto" }, nodo.texto));
  const resp = el("button", { class: "sec mini" }, "Responder");
  const hueco = el("div");
  resp.addEventListener("click", () => {
    if (hueco.firstChild) hueco.replaceChildren();
    else hueco.append(formRespuesta(postId, nodo.id, zona));
  });
  li.append(cuerpo, el("div", { class: "acciones peq" }, botonLike("comment", nodo.id, nodo.likes, nodo.yo_like), resp), hueco);
  if (nodo.hijos.length) {                       // caso recursivo: visita cada subarbol
    const sub = el("ul");
    sub.append(...nodo.hijos.map((h) => renderNodo(h, profundidad + 1, postId, zona)));
    li.append(sub);
  }                                              // caso base: hoja
  return li;
}

function formRespuesta(postId, parentId, zona) {
  const inp = el("input", { placeholder: parentId ? "Tu respuesta…" : "Escribe un comentario…", maxlength: "500" });
  const ok = el("button", { class: "mini" }, "Enviar");
  ok.addEventListener("click", async () => {
    try {
      await api(`/api/posts/${postId}/comentarios`, { method: "POST", body: { texto: inp.value, parent_id: parentId } });
      await pintarComentarios(postId, zona);
    } catch (e) { mostrarError("msg-app", e); }
  });
  return el("div", { class: "form-resp" }, inp, botonEmoji(inp), ok);
}

/* ===================== Buscador (barra superior + filtros avanzados) ===================== */
let ultimaConsulta = "";
let ultimoFiltro = null;
let temporizador;

async function buscarTexto(q, sinNavegar = false) {
  q = q.trim();
  if (q.length < 2) return mostrarError("msg-app", new Error("Escribe al menos 2 letras para buscar"));
  ultimaConsulta = q;
  $("sugerencias").hidden = true;
  if (!sinNavegar) await irA("buscar", false);
  const r = await api(`/api/buscar-rapido?q=${encodeURIComponent(q)}`);
  $("res-rapidos").replaceChildren(
    el("div", { class: "card" }, el("h2", {}, `Personas (${r.personas.length})`),
      ...(r.personas.length ? r.personas.map(itemUsuario) : [el("p", { class: "muted" }, "Nadie coincide con tu búsqueda.")])),
    el("div", { class: "card" }, el("h2", {}, `Grupos (${r.grupos.length})`),
      ...(r.grupos.length ? r.grupos.map((g) => filaGrupo(g, () => buscarTexto(q, true))) : [el("p", { class: "muted" }, "Ningún grupo coincide.")])));
}

$("form-busqueda").addEventListener("submit", (ev) => {
  ev.preventDefault();
  buscarTexto($("q").value).catch((e) => mostrarError("msg-app", e));
});

$("q").addEventListener("input", () => {
  clearTimeout(temporizador);
  const q = $("q").value.trim();
  if (q.length < 2) { $("sugerencias").hidden = true; return; }
  temporizador = setTimeout(async () => {
    try {
      const r = await api(`/api/buscar-rapido?q=${encodeURIComponent(q)}`);
      // En las sugerencias solo se muestra el nombre (los datos del perfil salen al presionarlo)
      const personas = r.personas.slice(0, 5).map((u) => el("button", { type: "button", class: "sug",
        onclick: () => { $("q").value = u.nombres; buscarTexto(u.nombres).catch((e) => mostrarError("msg-app", e)); } },
        avatar(u.nombres, true, u.foto), el("span", {}, el("strong", {}, u.nombres))));
      const grupos = r.grupos.slice(0, 3).map((g) => el("button", { type: "button", class: "sug",
        onclick: () => { $("sugerencias").hidden = true; abrirGrupo(g.id); } },
        avatarGrupo(g, true), el("span", {}, el("strong", {}, g.nombre), el("small", {}, `${g.miembros} miembros`))));
      $("sugerencias").replaceChildren(...personas, ...grupos,
        el("button", { type: "submit", class: "sug todos" }, `Ver todos los resultados para “${q}”`));
      $("sugerencias").hidden = false;
    } catch { $("sugerencias").hidden = true; }
  }, 250);
});

function construirFiltro() {
  const fac = $("b-facultad").value.trim(), ciclo = $("b-ciclo").value, inte = $("b-interes").value.trim();
  const a = [];
  if (fac) a.push({ campo: "facultad", cmp: "==", valor: fac });
  if (ciclo) a.push({ campo: "ciclo", cmp: ">=", valor: Number(ciclo) });
  const A = a.length ? { op: "AND", args: a } : null;
  const B = inte ? { campo: "intereses", cmp: "CONTAINS", valor: inte } : null;
  if (A && B) {
    const c = $("b-comb").value;
    if (c === "ANDNOT") return { op: "AND", args: [A, { op: "NOT", arg: B }] };
    return { op: c, args: [A, B] };
  }
  return A || B;
}

async function ejecutarBusqueda() {
  const filtro = ultimoFiltro;
  const r = await api("/api/buscar", { method: "POST", body: { filtro } });
  $("resultados").replaceChildren(
    el("div", { class: "card" }, el("h2", {}, `Resultados del filtro (${r.resultados.length})`), ...r.resultados.map(itemUsuario)));
}

$("btn-buscar").addEventListener("click", async () => {
  const f = construirFiltro();
  if (!f) return mostrarError("msg-app", new Error("Ingresa al menos un criterio"));
  ultimoFiltro = f;
  mostrarError("msg-app", null);
  try { await ejecutarBusqueda(); } catch (e) { mostrarError("msg-app", e); }
});

/* ===================== Reportes (aviso para la cuenta reportada + ventana de reporte) ===================== */
// Solo la cuenta reportada ve este aviso; nunca se revela quien la reporto. Maximo 1 consulta cada 30 s.
let ultimoAviso = 0;
async function avisoReportes() {
  if (Date.now() - ultimoAviso < 30000) return;
  ultimoAviso = Date.now();
  try {
    const r = await api("/api/mis-reportes");
    const c = $("aviso-reportes");
    if (r.reportes > 0) {
      c.textContent = `⚠️ Tu cuenta fue reportada por ${r.reportes} de ${r.limite} cuentas. ` +
        `Si llegas a ${r.limite} reportes, tu cuenta se suspenderá por ${r.dias} días.`;
      c.hidden = false;
    } else c.hidden = true;
  } catch { /* sin sesion: se ignora */ }
}

const MOTIVOS_REPORTE = { spam: "Spam", acoso: "Acoso o insultos", suplantacion: "Suplantación de identidad",
  contenido_inapropiado: "Contenido inapropiado", otro: "Otro" };

function reportarUsuario(u) {
  const motivo = el("select", {}, el("option", { value: "" }, "Elige un motivo…"),
    ...Object.entries(MOTIVOS_REPORTE).map(([k, v]) => el("option", { value: k }, v)));
  const detalle = el("textarea", { maxlength: "200", placeholder: "Detalles (opcional)" });
  const msg = el("p", { class: "error", role: "alert" });
  const enviar = el("button", { type: "button" }, "Enviar reporte");
  const cancelar = el("button", { type: "button", class: "sec" }, "Cancelar");
  const caja = el("div", { class: "modal-caja" }, el("h2", {}, `Reportar a ${u.nombres}`),
    motivo, detalle, msg, el("div", { class: "barra" }, enviar, cancelar));
  const cerrar = abrirModal(caja);
  cancelar.addEventListener("click", () => cerrar());
  enviar.addEventListener("click", async () => {
    if (!motivo.value) { msg.textContent = "Elige un motivo"; return; }
    enviar.disabled = true;
    try {
      await api(`/api/reportar/${u.id}`, { method: "POST", body: { motivo: motivo.value, detalle: detalle.value } });
      refrescarVista().catch(() => {});
      caja.replaceChildren(el("h2", {}, "Reporte enviado"),
        el("p", {}, "Gracias. La otra cuenta no sabrá quién la reportó."),
        el("button", { type: "button", onclick: () => cerrar() }, "Cerrar"));
    } catch (e) { msg.textContent = e.message; enviar.disabled = false; }
  });
}

/* ===================== Usuarios y amistad (AUTOMATA) ===================== */
// Botones de accion segun la relacion: se muestran en el muro de la persona
function botonesAccion(u, cerrar) {
  const rel = u.relacion || { estado: "INEXISTENTE" };
  const btn = (txt, fn, clase = "") => el("button", { type: "button", class: `mini ${clase}`,
    onclick: () => { cerrar(); fn(); } }, txt);
  const acc = (evento) => () => accionAmistad(u.id, evento);
  const botones = [];

  switch (rel.estado) {
    case "INEXISTENTE": case "RECHAZADA":
      botones.push(btn("Enviar solicitud", acc("enviar"))); break;
    case "PENDIENTE":
      if (rel.emisor_soy_yo) botones.push(btn("Cancelar solicitud", acc("cancelar"), "sec"));
      else botones.push(btn("Aceptar", acc("aceptar")), btn("Rechazar", acc("rechazar"), "sec"));
      break;
    case "ACEPTADA":
      botones.push(btn("Mensaje", () => abrirMensajes(u.id)), btn("Eliminar amigo", acc("eliminar_amigo"), "sec")); break;
    case "BLOQUEADA":
      if (rel.bloqueado_por_mi) botones.push(btn("Desbloquear", acc("desbloquear")));
  }
  if (rel.estado !== "BLOQUEADA") botones.push(btn("Bloquear", acc("bloquear"), "peligro"));
  // Reportar: una sola vez por cuenta, y se puede cancelar mientras el reporte siga activo
  if (rel.reporte === "activo") botones.push(btn("Cancelar reporte", () => cancelarReporte(u), "sec"));
  else if (rel.reporte === "cerrado") botones.push(el("span", { class: "muted" }, "Ya reportaste a esta cuenta"));
  else botones.push(btn("Reportar", () => reportarUsuario(u), "peligro"));
  return botones;
}

// En las listas solo se ve la foto y el nombre; al presionarlo se abre el muro personal de esa persona
function itemUsuario(u) {
  return el("div", { class: "usuario" }, avatar(u.nombres, false, u.foto),
    el("div", {}, el("button", { type: "button", class: "nombre-link", title: "Ver muro",
      onclick: () => abrirMuro(u.id) }, u.nombres)));
}

// Vuelve a pintar la vista actual (busqueda, amistades o muro) y actualiza los globos
async function refrescarVista() {
  if (tabActual === "buscar") {
    if (ultimaConsulta) await buscarTexto(ultimaConsulta, true);
    if (ultimoFiltro) await ejecutarBusqueda();
  } else if (tabActual === "amigos") await cargarAmigos();
  else if (tabActual === "perfil") await mostrarMuro(muroId);
  actualizarBadge();
}

async function accionAmistad(id, evento) {
  try {
    await api(`/api/amistad/${id}/${evento}`, { method: "POST" });
    mostrarError("msg-app", null);
    await refrescarVista();
  } catch (e) { mostrarError("msg-app", e); }
}

async function cancelarReporte(u) {
  if (!confirm(`¿Cancelar tu reporte contra ${u.nombres}?`)) return;
  try {
    await api(`/api/reportar/${u.id}`, { method: "DELETE" });
    mostrarError("msg-app", null);
    await refrescarVista();
  } catch (e) { mostrarError("msg-app", e); }
}

function panel(texto) {
  const p = $("panel-resultado");
  p.hidden = false;
  p.textContent = texto;
  p.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function cargarAmigos() {
  const d = await api("/api/amigos");
  const bloque = (titulo, lista) => el("div", { class: "card" }, el("h2", {}, `${titulo} (${lista.length})`),
    ...(lista.length ? lista.map(itemUsuario) : [el("p", { class: "muted" }, "—")]));
  $("listas-amigos").replaceChildren(
    bloque("Amigos", d.amigos), bloque("Solicitudes recibidas", d.recibidas),
    bloque("Solicitudes enviadas", d.enviadas), bloque("Bloqueados", d.bloqueados));
}

/* ===================== Grupos (conjunto de miembros) ===================== */
function avatarGrupo(g, peq = false, grande = false) {
  const tam = (peq ? " peq" : "") + (grande ? " grande" : "");
  if (g.foto) return el("img", { class: "avatar" + tam, src: `/api/imagenes/${g.foto}`, alt: g.nombre, loading: "lazy", decoding: "async" });
  return el("span", { class: "avatar grupo" + tam }, "👥");
}

// En la lista no hay "Abrir" ni "Salir": al presionar el grupo se entra, y para salir hay que estar dentro.
// Solo se ofrece "Unirme" a quien todavia no es miembro.
function filaGrupo(g, refrescar) {
  const botones = [];
  if (!g.soy_miembro) {
    botones.push(el("button", { class: "mini", onclick: async (ev) => {
      ev.stopPropagation();
      try { await api(`/api/grupos/${g.id}/unirse`, { method: "POST" }); mostrarError("msg-app", null); await refrescar(); }
      catch (e) { mostrarError("msg-app", e); }
    } }, "Unirme"));
  }
  return el("div", { class: "usuario foro fila-grupo clicable", role: "button", tabindex: "0",
    "aria-label": `Abrir grupo ${g.nombre}`,
    onclick: () => abrirGrupo(g.id),
    onkeydown: (ev) => { if (ev.key === "Enter" && ev.target === ev.currentTarget) abrirGrupo(g.id); } },
    avatarGrupo(g),
    el("div", { class: "grupo-info" }, el("strong", {}, g.nombre),
      el("span", { class: "tipo" }, `${g.miembros} miembro${g.miembros === 1 ? "" : "s"}`),
      g.descripcion ? el("p", { class: "muted" }, g.descripcion) : "",
      ...(botones.length ? [el("div", {}, ...botones)] : [])));
}

async function listarGrupos() {
  const lista = await api("/api/grupos");
  const nombre = el("input", { placeholder: "Nombre del grupo (ej. Matemática Discreta 2026)", maxlength: "60" });
  const desc = el("input", { placeholder: "Descripción (opcional)", maxlength: "200" });
  const crear = el("button", {}, "Crear grupo");
  crear.addEventListener("click", async () => {
    try {
      const r = await api("/api/grupos", { method: "POST", body: { nombre: nombre.value, descripcion: desc.value } });
      mostrarError("msg-app", null);
      await abrirGrupo(r.id);
    } catch (e) { mostrarError("msg-app", e); }
  });
  $("vista-grupos").replaceChildren(
    el("div", { class: "card" }, el("h2", {}, "Crea un grupo de estudio"),
      el("div", { class: "fila-2" }, nombre, crear), el("div", { class: "separa" }, desc)),
    el("div", { class: "card" }, el("h2", {}, `Grupos (${lista.length})`),
      ...(lista.length ? lista.map((g) => filaGrupo(g, listarGrupos)) : [el("p", { class: "muted vacio" }, "Todavía no hay grupos. ¡Crea el primero!")])));
}

async function mostrarGrupo(id) {
  const g = await api(`/api/grupos/${id}`);
  // Foto del grupo: solo la cambia el creador o un administrador
  const archivo = el("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", hidden: "" });
  archivo.addEventListener("change", async () => {
    const f = archivo.files[0];
    archivo.value = "";
    if (!f) return;
    try {
      const fotoId = await subirImagen(f, 400);
      await api(`/api/grupos/${id}/foto`, { method: "PUT", body: { foto_id: fotoId } });
      mostrarError("msg-app", null);
      await mostrarGrupo(id);
    } catch (e) { mostrarError("msg-app", e); }
  });
  const quitarFoto = async () => {
    try { await api(`/api/grupos/${id}/foto`, { method: "PUT", body: { foto_id: null } }); await mostrarGrupo(id); }
    catch (e) { mostrarError("msg-app", e); }
  };
  const botonesFoto = g.puedo_editar ? [
    el("button", { type: "button", class: "mini", onclick: () => archivo.click() }, g.foto ? "Cambiar foto" : "Subir foto"),
    ...(g.foto ? [el("button", { type: "button", class: "mini sec", onclick: quitarFoto }, "Quitar foto")] : []), archivo] : [];

  const cab = el("div", { class: "card" },
    el("button", { class: "sec mini", onclick: () => irA("grupos").catch((e) => mostrarError("msg-app", e)) }, "← Todos los grupos"),
    el("div", { class: "perfil-cab separa" }, avatarGrupo(g, false, true),
      el("div", {}, el("h2", {}, g.nombre),
        g.descripcion ? el("p", {}, g.descripcion) : "",
        el("p", { class: "muted" }, `${g.miembros} miembro${g.miembros === 1 ? "" : "s"}: ${g.nombres_miembros.join(", ")}${g.miembros > g.nombres_miembros.length ? "…" : ""}`),
        el("div", { class: "acciones" }, ...botonesFoto,
          ...(g.soy_creador ? [] : [el("button", { class: "mini " + (g.soy_miembro ? "sec" : ""), onclick: async () => {
            try { await api(`/api/grupos/${id}/unirse`, { method: "POST" }); await mostrarGrupo(id); }
            catch (e) { mostrarError("msg-app", e); }
          } }, g.soy_miembro ? "Salir del grupo" : "Unirme al grupo")]))))
  );
  const cont = el("div");
  const partes = [cab];
  let f = null;
  // El cuadro de publicar del grupo ya permite adjuntar fotos y archivos
  if (g.soy_miembro) {
    f = feed(cont, { grupoId: id, vacio: "Aún no hay publicaciones en este grupo. ¡Escribe la primera!" });
    partes.push(composer(id, f.nuevo), cont);
  } else partes.push(el("div", { class: "card" }, el("p", { class: "muted" }, "Únete al grupo para ver y compartir publicaciones.")));
  $("vista-grupos").replaceChildren(...partes);
  if (f) await f.cargar();
}

// Abre un grupo y lo registra en el historial (atras vuelve a donde estabas)
function abrirGrupo(id, empujar = true) {
  return irA("grupos", false, false).then(() => {
    if (empujar) history.pushState({ tab: "grupos", id }, "", "#grupos");
    return mostrarGrupo(id);
  }).catch((e) => mostrarError("msg-app", e));
}

/* ===================== SMarket (marketplace entre sanmarquinos) ===================== */
const MK_CATEGORIAS = { libros: "Libros y apuntes", utiles: "Útiles y materiales", tecnologia: "Tecnología",
  ropa: "Ropa y accesorios", hogar: "Hogar y muebles", comida: "Comida", servicios: "Servicios y clases", otros: "Otros" };
const MK_USO = { nuevo: "Nuevo", como_nuevo: "Como nuevo", usado: "Usado" };
const MK_MAX_FOTOS = 4;

// Filtros actuales: se conservan al salir y volver a SMarket
const mk = { q: "", cat: "", min: "", max: "", orden: "recientes", vista: "todo" };
let mkRecargar = async () => {};      // vuelve a cargar la lista visible (la reemplaza cargarMarket)
let borradorChat = null;              // mensaje inicial al escribir al vendedor desde un articulo

const soles = (n) => (n === 0 ? "Gratis" : "S/ " + n.toLocaleString("es-PE", {
  minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 }));

function hace(s) {
  const seg = Math.max(0, (Date.now() - new Date(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : s + "Z")) / 1000);
  const min = Math.floor(seg / 60);
  if (min < 1) return "hace un momento";
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.floor(h / 24);
  return d < 30 ? `hace ${d} d` : fecha(s).split(",")[0];
}

async function cargarMarket() {
  const grid = el("div", { class: "mk-grid" });
  const aviso = el("p", { class: "muted vacio", hidden: "" });
  const mas = el("button", { type: "button", class: "sec separa", hidden: "" }, "Ver más artículos");
  let pag = 0;

  const textoVacio = () => ({
    guardados: "Aún no guardaste artículos. Toca el corazón de un artículo para guardarlo.",
    mios: "Aún no publicaste artículos. Usa «Vender algo» para empezar.",
  }[mk.vista] || "No hay artículos con esos filtros. Prueba con otra búsqueda o categoría.");

  const cargar = async (reiniciar = false) => {
    if (reiniciar) { pag = 0; grid.replaceChildren(); }
    mas.disabled = true;
    const q = new URLSearchParams({ pag, vista: mk.vista, orden: mk.orden });
    for (const k of ["q", "cat", "min", "max"]) if (mk[k]) q.set(k, mk[k]);
    const r = await api("/api/market?" + q);
    grid.append(...r.items.map((m) => tarjetaMarket(m)));
    pag++;
    mas.hidden = !r.hay_mas;
    mas.disabled = false;
    aviso.textContent = textoVacio();
    aviso.hidden = grid.children.length > 0;
  };
  const alFallar = (e) => { mas.disabled = false; mostrarError("msg-app", e); };
  mkRecargar = () => cargar(true);
  mas.addEventListener("click", () => cargar().catch(alFallar));

  // --- filtros ---
  const buscar = el("input", { type: "search", class: "mk-buscar", placeholder: "Buscar en SMarket", "aria-label": "Buscar artículos" });
  buscar.value = mk.q;
  const cat = el("select", { "aria-label": "Categoría" }, el("option", { value: "" }, "Todas las categorías"),
    ...Object.entries(MK_CATEGORIAS).map(([k, v]) => el("option", { value: k }, v)));
  cat.value = mk.cat;
  const orden = el("select", { "aria-label": "Ordenar por" },
    el("option", { value: "recientes" }, "Más recientes"),
    el("option", { value: "precio_asc" }, "Precio: menor a mayor"),
    el("option", { value: "precio_desc" }, "Precio: mayor a menor"));
  orden.value = mk.orden;
  const min = el("input", { type: "number", min: "0", step: "any", placeholder: "Precio mínimo (S/)", "aria-label": "Precio mínimo" });
  const max = el("input", { type: "number", min: "0", step: "any", placeholder: "Precio máximo (S/)", "aria-label": "Precio máximo" });
  min.value = mk.min;
  max.value = mk.max;

  let t;
  const aplicar = () => {
    Object.assign(mk, { q: buscar.value.trim(), cat: cat.value, orden: orden.value, min: min.value, max: max.value });
    cargar(true).catch(alFallar);
  };
  buscar.addEventListener("input", () => { clearTimeout(t); t = setTimeout(aplicar, 300); });
  [cat, orden, min, max].forEach((c) => c.addEventListener("change", aplicar));

  const vistas = { todo: "Explorar", guardados: "Guardados", mios: "Mis artículos" };
  const claves = Object.keys(vistas);
  const botonesVista = claves.map((k) => el("button", { type: "button", class: k === mk.vista ? "activo" : "",
    onclick: () => {
      mk.vista = k;
      botonesVista.forEach((b, i) => b.classList.toggle("activo", claves[i] === k));
      cargar(true).catch(alFallar);
    } }, vistas[k]));

  const vender = el("button", { type: "button", onclick: () => formularioVenta(() => {
    mk.vista = "mios";
    cargarMarket().catch((e) => mostrarError("msg-app", e));
  }) }, "＋ Vender algo");

  $("vista-market").replaceChildren(
    el("div", { class: "card" },
      el("div", { class: "mk-cab" },
        el("div", {}, el("h2", {}, "SMarket"),
          el("p", { class: "muted" }, "Compra y vende entre sanmarquinos: libros, apuntes, tecnología y más.")),
        vender),
      el("div", { class: "segmento tres separa" }, ...botonesVista),
      el("div", { class: "mk-filtros separa" }, buscar, cat, orden, min, max)),
    grid, aviso, mas);
  await cargar(true);
}

function botonGuardar(m, alCambiar) {
  const b = el("button", { type: "button", class: "mk-guardar", title: "Guardar", "aria-label": "Guardar artículo" });
  const pintar = () => {
    b.textContent = m.guardado ? "❤️" : "🤍";
    b.setAttribute("aria-pressed", String(m.guardado));
  };
  pintar();
  b.addEventListener("click", async (ev) => {
    ev.stopPropagation();                // no abrir el detalle al guardar
    try {
      m.guardado = (await api(`/api/market/${m.id}/guardar`, { method: "POST" })).guardado;
      pintar();
      if (alCambiar) alCambiar();
    } catch (e) { mostrarError("msg-app", e); }
  });
  return b;
}

function tarjetaMarket(m) {
  const abrir = () => detalleMarket(m.id);
  // En "Guardados", quitar el corazon saca el articulo de la lista
  const guardar = botonGuardar(m, () => { if (mk.vista === "guardados") mkRecargar().catch((e) => mostrarError("msg-app", e)); });
  return el("div", { class: "mk-card" + (m.vendido ? " vendido" : ""), role: "button", tabindex: "0",
    "aria-label": `${m.titulo}, ${soles(m.precio)}`, onclick: abrir,
    onkeydown: (ev) => { if ((ev.key === "Enter" || ev.key === " ") && ev.target === ev.currentTarget) { ev.preventDefault(); abrir(); } } },
    el("div", { class: "mk-foto" },
      el("img", { src: `/api/imagenes/${m.imagenes[0]}`, alt: "", loading: "lazy", decoding: "async" }),
      ...(m.vendido ? [el("span", { class: "mk-sello" }, "Vendido")] : []),
      ...(m.mio ? [] : [guardar])),
    el("div", { class: "mk-info" },
      el("strong", { class: "mk-precio" }, soles(m.precio)),
      el("span", { class: "mk-titulo" }, m.titulo),
      el("small", { class: "muted" }, `${m.lugar || m.vendedor.facultad || "UNMSM"} · ${hace(m.fecha)}`)));
}

async function detalleMarket(id) {
  const caja = el("div", { class: "modal-caja mk-detalle" }, el("p", { class: "muted vacio" }, "Cargando…"));
  let cambio = false;
  const cerrar = abrirModal(caja, () => { if (cambio) mkRecargar().catch((e) => mostrarError("msg-app", e)); });
  try {
    pintarDetalle(caja, await api(`/api/market/${id}`), cerrar, () => { cambio = true; });
  } catch (e) {
    caja.replaceChildren(el("p", { class: "error" }, e.message), el("button", { type: "button", onclick: () => cerrar() }, "Cerrar"));
  }
}

function pintarDetalle(caja, m, cerrar, marcarCambio) {
  const aviso = el("p", { class: "error", role: "alert" });
  const falla = (e) => { aviso.textContent = e.message; };
  const recargar = async () => {
    marcarCambio();
    pintarDetalle(caja, await api(`/api/market/${m.id}`), cerrar, marcarCambio);
  };

  // Galeria: foto grande + miniaturas
  const grande = el("img", { class: "mk-grande", src: `/api/imagenes/${m.imagenes[0]}`, alt: m.titulo });
  const minis = m.imagenes.length > 1 ? el("div", { class: "mk-minis" }, ...m.imagenes.map((fid, i) =>
    el("button", { type: "button", class: "mk-mini" + (i === 0 ? " activa" : ""), "aria-label": `Foto ${i + 1}`,
      onclick: () => {
        grande.src = `/api/imagenes/${fid}`;
        [...minis.children].forEach((x, j) => x.classList.toggle("activa", j === i));
      } }, el("img", { src: `/api/imagenes/${fid}`, alt: "" })))) : null;

  const v = m.vendedor;
  const acciones = [];
  const contacto = [];
  if (m.mio) {
    acciones.push(
      el("button", { type: "button", onclick: async () => {
        try { await api(`/api/market/${m.id}/vendido`, { method: "PUT", body: { vendido: !m.vendido } }); await recargar(); }
        catch (e) { falla(e); }
      } }, m.vendido ? "Marcar como disponible" : "Marcar como vendido"),
      el("button", { type: "button", class: "peligro", onclick: async () => {
        if (!confirm("¿Eliminar este artículo? No se puede deshacer.")) return;
        try { await api(`/api/market/${m.id}`, { method: "DELETE" }); marcarCambio(); cerrar(); }
        catch (e) { falla(e); }
      } }, "🗑 Eliminar"));
  } else {
    // Los mensajes son solo entre amigos: si aun no lo son, se ofrece agregar al vendedor
    const rel = v.relacion || { estado: "INEXISTENTE" };
    const evento = async (ev) => {
      try { await api(`/api/amistad/${v.id}/${ev}`, { method: "POST" }); actualizarBadge(); await recargar(); }
      catch (e) { falla(e); }
    };
    if (rel.estado === "ACEPTADA") {
      acciones.push(el("button", { type: "button", onclick: () => {
        borradorChat = `Hola, me interesa tu artículo «${m.titulo}» (${soles(m.precio)}). ¿Sigue disponible?`;
        cerrar();
        abrirMensajes(v.id);
      } }, "💬 Enviar mensaje"));
    } else if (rel.estado === "INEXISTENTE" || rel.estado === "RECHAZADA") {
      contacto.push(el("p", { class: "muted" }, "Para escribirle al vendedor primero deben ser amigos."),
        el("button", { type: "button", class: "mini", onclick: () => evento("enviar") }, "Enviar solicitud de amistad"));
    } else if (rel.estado === "PENDIENTE") {
      if (rel.emisor_soy_yo) contacto.push(el("p", { class: "muted" }, "Solicitud enviada. Cuando el vendedor la acepte, podrás escribirle."));
      else contacto.push(el("p", { class: "muted" }, "El vendedor te envió una solicitud de amistad."),
        el("button", { type: "button", class: "mini", onclick: () => evento("aceptar") }, "Aceptar solicitud"));
    } else {
      contacto.push(el("p", { class: "muted" }, "No puedes escribirle a este vendedor."));
    }
    acciones.push(el("button", { type: "button", class: "sec", onclick: async () => {
      try { await api(`/api/market/${m.id}/guardar`, { method: "POST" }); await recargar(); }
      catch (e) { falla(e); }
    } }, m.guardado ? "❤️ Guardado" : "🤍 Guardar"));
  }

  caja.replaceChildren(el("div", { class: "mk-det-grid" },
    el("div", { class: "mk-galeria" }, grande, ...(minis ? [minis] : [])),
    el("div", { class: "mk-det-info" },
      el("div", { class: "mk-det-cab" }, el("h2", {}, m.titulo),
        el("button", { type: "button", class: "mini sec", "aria-label": "Cerrar", onclick: () => cerrar() }, "✕")),
      el("p", { class: "mk-precio grande" }, soles(m.precio)),
      ...(m.vendido ? [el("span", { class: "estado BLOQUEADA" }, "Vendido")] : []),
      el("p", { class: "muted" }, `${MK_CATEGORIAS[m.categoria]} · ${MK_USO[m.uso]} · publicado ${hace(m.fecha)}`),
      ...(m.lugar ? [el("p", {}, `📍 ${m.lugar}`)] : []),
      ...(m.descripcion ? [el("p", { class: "texto" }, m.descripcion)] : []),
      el("div", { class: "autor separa" }, avatar(v.nombres, false, v.foto),
        el("div", {}, el("button", { type: "button", class: "nombre-link",
          onclick: () => { cerrar(); abrirMuro(v.id); } }, m.mio ? "Tú" : v.nombres),
          el("span", { class: "muted" }, v.facultad ? `Vendedor · ${v.facultad}` : "Vendedor"))),
      ...(contacto.length ? [el("div", { class: "mk-contacto" }, ...contacto)] : []),
      el("div", { class: "acciones" }, ...acciones),
      aviso)));
}

// Ventana para publicar un articulo (1 a 4 fotos)
function formularioVenta(alCrear) {
  const campo = (etiqueta, control) => el("label", {}, etiqueta, control);
  const titulo = el("input", { maxlength: "80", placeholder: "¿Qué vendes?", required: "" });
  const precio = el("input", { type: "number", min: "0", max: "100000", step: "0.01", inputmode: "decimal",
    placeholder: "0 para regalarlo", required: "" });
  const cat = el("select", { required: "" }, el("option", { value: "" }, "Elige una categoría…"),
    ...Object.entries(MK_CATEGORIAS).map(([k, v]) => el("option", { value: k }, v)));
  const uso = el("select", {}, ...Object.entries(MK_USO).map(([k, v]) => el("option", { value: k }, v)));
  const lugar = el("input", { maxlength: "80", placeholder: "Ej. Puerta 3 de la facultad" });
  const desc = el("textarea", { maxlength: "1000", placeholder: "Describe el artículo: estado, medidas, motivo de venta…" });

  const fotos = [];
  const vista = el("div", { class: "preview", hidden: "" });
  const fotoIn = el("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", multiple: "", hidden: "" });
  const agregar = el("button", { type: "button", class: "sec mini", onclick: () => fotoIn.click() }, "📷 Agregar fotos");
  const pintarFotos = () => {
    vista.replaceChildren(...fotos.map((f, i) => el("div", { class: "item" },
      el("img", { src: URL.createObjectURL(f), alt: `Foto ${i + 1}` }),
      el("button", { type: "button", class: "sec mini", onclick: () => { fotos.splice(i, 1); pintarFotos(); } }, "Quitar"))));
    vista.hidden = !fotos.length;
    agregar.hidden = fotos.length >= MK_MAX_FOTOS;
  };
  fotoIn.addEventListener("change", () => {
    const nuevas = [...fotoIn.files];
    fotoIn.value = "";
    for (const f of nuevas) if (fotos.length < MK_MAX_FOTOS) fotos.push(f);
    pintarFotos();
  });

  const msg = el("p", { class: "error", role: "alert" });
  const publicar = el("button", { type: "submit" }, "Publicar en SMarket");
  const cancelar = el("button", { type: "button", class: "sec" }, "Cancelar");
  const form = el("form", { class: "mk-form" },
    campo("Título", titulo), campo("Precio (S/)", precio), campo("Categoría", cat), campo("Estado", uso),
    campo("Lugar de entrega", lugar), campo("Descripción", desc),
    el("div", {}, el("strong", {}, `Fotos (1 a ${MK_MAX_FOTOS})`), vista, agregar, fotoIn),
    msg, el("div", { class: "barra" }, publicar, cancelar));
  const cerrar = abrirModal(el("div", { class: "modal-caja" }, el("h2", {}, "Vender algo"), form));
  cancelar.addEventListener("click", () => cerrar());

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!fotos.length) { msg.textContent = "Agrega al menos una foto"; return; }
    publicar.disabled = true;
    msg.textContent = "";
    try {
      const imagenes = [];
      for (const f of fotos) imagenes.push(await subirImagen(f));
      await api("/api/market", { method: "POST", body: { titulo: titulo.value, precio: precio.value,
        categoria: cat.value, uso: uso.value, lugar: lugar.value, descripcion: desc.value, imagenes } });
      cerrar();
      alCrear();
    } catch (e) { msg.textContent = e.message; publicar.disabled = false; }
  });
}

/* ===================== Mensajes directos (solo entre amigos) ===================== */
let sondeo = null;            // temporizador que actualiza el chat abierto
let badgeIniciado = false;
function detenerSondeo() { clearInterval(sondeo); sondeo = null; }

function pintarBadge(id, total) {
  const b = $(id);
  b.textContent = total > 99 ? "99+" : String(total);
  b.hidden = total === 0;
}

// Globos del menu: mensajes sin leer y solicitudes de amistad recibidas
async function actualizarBadge() {
  if (document.hidden) return;
  try {
    const n = await api("/api/notificaciones");
    pintarBadge("badge-msg", n.mensajes);
    pintarBadge("badge-amigos", n.solicitudes);
  } catch { /* sin sesion o sin red: se reintenta en el siguiente ciclo */ }
}

// Abre el chat con un amigo y lo registra en el historial
function abrirMensajes(id, empujar = true) {
  return irA("mensajes", false, false).then(() => {
    if (empujar) history.pushState({ tab: "mensajes", id }, "", "#mensajes");
    return cargarMensajes(id);
  }).catch((e) => mostrarError("msg-app", e));
}

async function cargarMensajes(abrirId = null) {
  let convs = [], activo = null, traerActivo = null;
  let extra = null;             // conversacion abierta desde "Nuevo mensaje" que aun no tiene mensajes
  let verArchivados = false;    // la lista muestra los chats archivados en vez de los normales
  const lista = el("div", { class: "chat-lista" });
  const textoVacio = () => el("p", { class: "muted vacio" }, "Elige una conversación o usa «Nuevo mensaje».");
  const panelChat = el("div", { class: "chat-panel" }, textoVacio());
  $("vista-mensajes").replaceChildren(el("div", { class: "chat-layout" }, lista, panelChat));
  lista.addEventListener("scroll", cerrarMenusChat);

  // --- acciones sobre un chat (todas son "solo para mi") ---
  const cerrarActivo = () => { activo = null; traerActivo = null; panelChat.replaceChildren(textoVacio()); };
  const recargarLista = async () => {
    convs = await api("/api/mensajes");
    pintarLista();
    actualizarBadge();
  };

  const eliminarChat = async (c) => {
    if (!confirm(`¿Eliminar tu chat con ${c.nombres}? Desaparecerá de tu lista y se borrarán tus mensajes; la otra persona conserva los suyos.`)) return;
    try {
      await api(`/api/mensajes/${c.id}`, { method: "DELETE" });
      if (extra && extra.id === c.id) extra = null;
      if (activo === c.id) cerrarActivo();
      mostrarError("msg-app", null);
      await recargarLista();
    } catch (e) { mostrarError("msg-app", e); }
  };

  const archivarChat = async (c, valor) => {
    try {
      await api(`/api/chats/${c.id}/archivar`, { method: "POST", body: { archivado: valor } });
      c.archivado = valor;
      if (extra && extra.id === c.id) extra = null;
      if (valor && activo === c.id) cerrarActivo();
      mostrarError("msg-app", null);
      await recargarLista();
    } catch (e) { mostrarError("msg-app", e); }
  };

  const pintarLista = () => {
    const todas = [...convs];
    if (extra && !todas.some((x) => x.id === extra.id)) todas.unshift(extra);
    const archivados = todas.filter((c) => c.archivado);
    if (verArchivados && !archivados.length) verArchivados = false;
    const items = verArchivados ? archivados : todas.filter((c) => !c.archivado);

    const cabecera = [el("button", { type: "button", class: "chat-nuevo",
      onclick: () => nuevoMensaje().catch((e) => mostrarError("msg-app", e)) }, "✏️ Nuevo mensaje")];
    if (verArchivados) {
      cabecera.push(el("button", { type: "button", class: "chat-arch sec",
        onclick: () => { verArchivados = false; pintarLista(); } }, "← Volver a mis chats"));
    } else if (archivados.length) {
      cabecera.push(el("button", { type: "button", class: "chat-arch sec",
        onclick: () => { verArchivados = true; pintarLista(); } }, `📦 Archivados (${archivados.length})`));
    }

    const filas = items.map((c) => {
      const item = el("button", { type: "button", class: "chat-item" + (c.id === activo ? " activo" : "") },
        avatar(c.nombres, true, c.foto),
        el("span", { class: "chat-meta" }, el("strong", {}, c.nombres), el("small", {}, c.ultimo || "Sin mensajes")),
        ...(c.no_leidos ? [el("span", { class: "badge" }, String(c.no_leidos))] : []));
      item.addEventListener("click", () => abrir(c).catch((e) => mostrarError("msg-app", e)));
      // Esquina del chat: menu con Archivar / Eliminar
      const opc = el("button", { type: "button", class: "chat-opc", title: "Opciones del chat",
        "aria-label": `Opciones del chat con ${c.nombres}`, "aria-haspopup": "menu" }, "⋯");
      opc.addEventListener("click", () => menuFlotante(opc, [
        [c.archivado ? "Desarchivar chat" : "Archivar chat", () => archivarChat(c, !c.archivado)],
        ["Eliminar chat", () => eliminarChat(c), "peligro"]]));
      return el("div", { class: "chat-fila" }, item, opc);
    });

    lista.replaceChildren(...cabecera, ...(filas.length ? filas : [el("p", { class: "muted vacio" },
      verArchivados ? "No tienes chats archivados." : "Aún no tienes conversaciones. Usa «Nuevo mensaje».")]));
  };

  const abrir = async (c) => {
    if (!convs.some((x) => x.id === c.id)) extra = c;
    activo = c.id;
    traerActivo = null;
    let ultimoId = null;
    let adj = null;                       // adjunto pendiente: { tipo: "img" | "doc", f: File }
    const caja = el("div", { class: "chat-msgs", role: "log" });
    const inp = el("input", { placeholder: "Escribe un mensaje…", maxlength: "1000" });
    const enviar = el("button", { type: "submit" }, "Enviar");
    if (borradorChat) { inp.value = borradorChat; borradorChat = null; }   // viene de un articulo de SMarket

    // --- adjuntos (foto o archivo) ---
    const vistaAdj = el("div", { class: "chat-adj", hidden: "" });
    const fotoIn = el("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", hidden: "" });
    const docIn = el("input", { type: "file", accept: ACCEPT_ARCHIVOS, hidden: "" });
    const pintarAdj = () => {
      if (!adj) { vistaAdj.hidden = true; vistaAdj.replaceChildren(); return; }
      vistaAdj.replaceChildren(
        adj.tipo === "img" ? el("img", { src: URL.createObjectURL(adj.f), alt: "Vista previa" })
          : el("span", { class: "archivo" }, ...contenidoArchivo(adj.f.name, adj.f.size)),
        el("button", { type: "button", class: "sec mini", onclick: () => { adj = null; pintarAdj(); } }, "Quitar"));
      vistaAdj.hidden = false;
    };
    const elegir = (f, tipo) => {
      if (!f) return;
      if (tipo === "doc" && f.size > MAX_ARCHIVO)
        return mostrarError("msg-app", new Error("El archivo no puede pasar de 5 MB"));
      mostrarError("msg-app", null);
      adj = { tipo, f };
      pintarAdj();
    };
    fotoIn.addEventListener("change", () => { const f = fotoIn.files[0]; fotoIn.value = ""; elegir(f, "img"); });
    docIn.addEventListener("change", () => { const f = docIn.files[0]; docIn.value = ""; elegir(f, "doc"); });
    const btnFoto = el("button", { type: "button", class: "icono-btn", title: "Enviar foto", "aria-label": "Enviar foto",
      onclick: () => fotoIn.click() }, "📷");
    const btnDoc = el("button", { type: "button", class: "icono-btn", title: "Enviar archivo", "aria-label": "Enviar archivo",
      onclick: () => docIn.click() }, "📎");
    const form = el("form", { class: "chat-form" }, btnFoto, btnDoc, fotoIn, docIn, inp, botonEmoji(inp), enviar);

    const nodos = new Map();      // id de mensaje -> funcion que lo vuelve a pintar (para cambios en vivo)
    let sync = null;              // hora del servidor hasta la que ya vimos editados/eliminados

    const burbuja = (m0) => {
      let d = m0;
      const nodo = el("div", { class: "burbuja msg-wrap " + (d.mio ? "mia" : "suya") });
      const quitar = () => { nodo.remove(); nodos.delete(d.id); };

      const editar = () => {
        const inp = el("input", { value: d.texto, maxlength: "1000", "aria-label": "Editar mensaje" });
        const guardar = el("button", { type: "button", class: "mini" }, "Guardar");
        const cancelar = el("button", { type: "button", class: "mini sec" }, "Cancelar");
        const confirmar = async () => {
          const t = inp.value.trim();
          if (!t || t === d.texto) return pintar();
          guardar.disabled = true;
          try {
            d = await api(`/api/mensajes/${c.id}/${d.id}`, { method: "PUT", body: { texto: t } });
            mostrarError("msg-app", null);
            pintar();
          } catch (e) { guardar.disabled = false; mostrarError("msg-app", e); }
        };
        guardar.addEventListener("click", confirmar);
        cancelar.addEventListener("click", () => pintar());
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") { ev.preventDefault(); confirmar(); }
          if (ev.key === "Escape") pintar();
        });
        nodo.replaceChildren(inp, el("div", { class: "msg-edit" }, guardar, cancelar));
        inp.focus();
      };

      const borrar = async (para) => {
        const aviso = para === "todos" ? "¿Eliminar este mensaje para todos?" : "¿Eliminar este mensaje solo para ti?";
        if (!confirm(aviso)) return;
        try {
          await api(`/api/mensajes/${c.id}/${d.id}?para=${para}`, { method: "DELETE" });
          mostrarError("msg-app", null);
          if (para === "mi") quitar();
          else { d = { ...d, eliminado: true, texto: "", imagen: null, archivo: null }; pintar(); }
        } catch (e) { mostrarError("msg-app", e); }
      };

      function pintar() {
        nodo.classList.toggle("eliminada", d.eliminado);
        const menu = el("div", { class: "msg-menu", hidden: "" });
        const opcion = (txt, fn) => el("button", { type: "button", onclick: () => { menu.hidden = true; fn(); } }, txt);
        if (d.mio && !d.eliminado) menu.append(opcion("Editar", editar));
        menu.append(opcion("Eliminar para mí", () => borrar("mi")));
        if (d.mio && !d.eliminado) menu.append(opcion("Eliminar para todos", () => borrar("todos")));
        const abrirMenu = el("button", { type: "button", class: "msg-opc", "aria-label": "Opciones del mensaje",
          onclick: () => { menu.hidden = !menu.hidden; } }, "⋯");
        nodo.replaceChildren(
          ...(d.imagen ? [el("a", { href: `/api/imagenes/${d.imagen}`, target: "_blank", rel: "noopener" },
            el("img", { class: "msg-img", src: `/api/imagenes/${d.imagen}`, alt: "Foto enviada", loading: "lazy" }))] : []),
          ...(d.archivo ? [chipArchivo(d.archivo)] : []),
          ...(d.eliminado || d.texto ? [el("p", { class: "texto" + (d.eliminado ? " msg-borrado" : "") },
            d.eliminado ? "Se eliminó este mensaje" : d.texto)] : []),
          el("div", { class: "msg-pie" }, el("small", {}, fecha(d.fecha) + (d.editado ? " · editado" : "")), abrirMenu),
          menu);
      }

      pintar();
      nodos.set(d.id, (nuevo) => { d = nuevo; pintar(); });
      return nodo;
    };

    // Trae lo editado/eliminado por la otra persona desde la ultima vez
    const sincronizar = async () => {
      const r = await api(`/api/mensajes/${c.id}/cambios` + (sync ? `?desde=${encodeURIComponent(sync)}` : ""));
      sync = r.ahora;
      for (const m of r.cambios) { const act = nodos.get(m.id); if (act) act(m); }
    };
    const traer = async (forzar = false) => {
      const msgs = await api(`/api/mensajes/${c.id}` + (ultimoId ? `?despues=${ultimoId}` : ""));
      if (!msgs.length) return;
      const abajo = caja.scrollHeight - caja.scrollTop - caja.clientHeight < 60;
      caja.querySelector(".vacio")?.remove();
      caja.append(...msgs.map(burbuja));
      ultimoId = msgs[msgs.length - 1].id;
      if (forzar || abajo) caja.scrollTop = caja.scrollHeight;
    };

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const texto = inp.value.trim();
      if (!texto && !adj) return;
      enviar.disabled = true;
      try {
        const body = { texto };
        if (adj && adj.tipo === "img") body.imagen_id = await subirImagen(adj.f);
        else if (adj) body.archivo_id = (await subirArchivo(adj.f)).id;
        await api(`/api/mensajes/${c.id}`, { method: "POST", body });
        inp.value = "";
        adj = null;
        pintarAdj();
        mostrarError("msg-app", null);
        await traer(true);
        if (c.archivado) { c.archivado = false; await recargarLista(); }   // escribir saca el chat del archivo
      } catch (e) { mostrarError("msg-app", e); }
      enviar.disabled = false;
      inp.focus();
    });

    // Vaciar chat (solo para mi): se borran los mensajes pero la conversacion sigue en mi lista
    const vaciarChat = async () => {
      if (!confirm(`¿Vaciar el chat con ${c.nombres}? Se borrarán todos los mensajes para ti; la otra persona conserva los suyos.`)) return;
      try {
        await api(`/api/chats/${c.id}/vaciar`, { method: "POST" });
        nodos.clear();
        ultimoId = null;
        caja.replaceChildren(el("p", { class: "muted vacio" }, "Chat vacío. ¡Escribe algo!"));
        mostrarError("msg-app", null);
        await recargarLista();
      } catch (e) { mostrarError("msg-app", e); }
    };

    // Menu de la cabecera: Vaciar / Archivar / Eliminar
    const opcChat = el("button", { type: "button", class: "chat-opc", title: "Opciones del chat",
      "aria-label": "Opciones del chat", "aria-haspopup": "menu" }, "⋯");
    opcChat.addEventListener("click", () => menuFlotante(opcChat, [
      ["Vaciar chat", vaciarChat],
      [c.archivado ? "Desarchivar chat" : "Archivar chat", () => archivarChat(c, !c.archivado)],
      ["Eliminar chat", () => eliminarChat(c), "peligro"]]));

    panelChat.replaceChildren(
      el("div", { class: "chat-cab" }, avatar(c.nombres, true, c.foto), el("strong", {}, c.nombres),
        el("span", { class: "espacio" }), opcChat),
      caja, ...(c.puede_escribir === false ? [] : [vistaAdj]),
      c.puede_escribir === false ? el("p", { class: "muted aviso-chat" }, c.aviso) : form);
    pintarLista();
    await sincronizar();          // punto de partida de los cambios en vivo
    await traer(true);
    if (!ultimoId) caja.append(el("p", { class: "muted vacio" }, "Aún no hay mensajes. ¡Saluda!"));
    // mensajes nuevos cada 4 s; cambios (editados/eliminados) solo en los ciclos "lentos"
    traerActivo = async (conCambios) => { await traer(); if (conCambios) await sincronizar(); };
    inp.focus();
    actualizarBadge();
  };

  // Selector de amigos para empezar una conversacion nueva
  const nuevoMensaje = async () => {
    const d = await api("/api/amigos");
    const buscar = el("input", { type: "search", placeholder: "Buscar amigo…", "aria-label": "Buscar amigo" });
    const cont = el("div", { class: "chat-picker" });
    const pintar = () => {
      const t = buscar.value.trim().toLowerCase();
      const l = d.amigos.filter((a) => a.nombres.toLowerCase().includes(t));
      cont.replaceChildren(...(l.length ? l.map((a) => {
        const b = el("button", { type: "button", class: "chat-item" }, avatar(a.nombres, true, a.foto),
          el("span", { class: "chat-meta" }, el("strong", {}, a.nombres)));
        b.addEventListener("click", () => abrir(convs.find((x) => x.id === a.id) ||
          { id: a.id, nombres: a.nombres, foto: a.foto, puede_escribir: true, aviso: "" })
          .catch((e) => mostrarError("msg-app", e)));
        return b;
      }) : [el("p", { class: "muted vacio" }, d.amigos.length ? "Nadie coincide con tu búsqueda." : "Aún no tienes amigos para escribirles.")]));
    };
    buscar.addEventListener("input", pintar);
    activo = null;
    traerActivo = null;
    panelChat.replaceChildren(el("div", { class: "chat-cab" }, el("strong", {}, "Nuevo mensaje")),
      el("div", { class: "chat-buscar" }, buscar), cont);
    pintarLista();
    pintar();
    buscar.focus();
  };

  // Cada 4 s: mensajes nuevos del chat abierto. Cada 12 s: cambios en mensajes y lista de conversaciones.
  let ciclo = 0;
  const tick = async () => {
    if (document.hidden) return;
    const lento = ++ciclo % 3 === 0;
    try { if (traerActivo) await traerActivo(lento); }
    catch (e) { traerActivo = null; mostrarError("msg-app", e); }
    if (lento) { try { convs = await api("/api/mensajes"); pintarLista(); } catch { /* se reintenta */ } }
  };

  convs = await api("/api/mensajes");
  if (tabActual !== "mensajes") return;           // el usuario ya cambio de pestana
  pintarLista();
  detenerSondeo();
  sondeo = setInterval(tick, 4000);
  if (abrirId) {
    let c = convs.find((x) => x.id === abrirId);
    if (!c) {                                     // amigo sin conversacion todavia (ej. boton "Mensaje" del perfil)
      const a = (await api("/api/amigos")).amigos.find((x) => x.id === abrirId);
      if (a) c = { id: a.id, nombres: a.nombres, foto: a.foto, puede_escribir: true, aviso: "" };
    }
    if (c) await abrir(c);
  }
}

/* ===================== Muro personal (mi perfil y el de los demás) ===================== */
let muroId = null;      // perfil que se está viendo en la pestaña "perfil"

// Abre el muro de alguien y lo registra en el historial (atras vuelve a donde estabas).
// El menu solo marca "Mi perfil" cuando el muro es el mio.
function abrirMuro(id, empujar = true) {
  return irA("perfil", false, false).then(() => {
    marcarMenu(id === miId ? "perfil" : null);
    if (empujar) history.pushState({ tab: "perfil", id }, "", "#perfil");
    return mostrarMuro(id);
  }).catch((e) => mostrarError("msg-app", e));
}

// "Mi perfil" = mi propio muro (function declaration: se usa en CARGADORES antes de llegar aqui)
async function cargarPerfil() {
  return mostrarMuro(null);
}

async function mostrarMuro(id = null) {
  const uid = id || miId;
  muroId = uid;
  const [u, mio] = await Promise.all([
    api(`/api/perfiles/${uid}`),
    uid === miId ? api("/api/me") : null,      // solo lo necesito para editar mi propio perfil
  ]);
  marcarMenu(uid === miId ? "perfil" : null);
  const rel = u.relacion || { estado: "INEXISTENTE" };
  const textoEstado = u.soy_yo ? null : {
    ACEPTADA: "Son amigos",
    PENDIENTE: rel.emisor_soy_yo ? "Solicitud enviada" : "Te envió una solicitud",
    RECHAZADA: "Solicitud rechazada",
    BLOQUEADA: "Bloqueado",
  }[rel.estado];
  const stats = u.puede_ver_muro
    ? `${u.n_posts} publicación${u.n_posts === 1 ? "" : "es"} · ${u.n_amigos} amigo${u.n_amigos === 1 ? "" : "s"}` : "";

  // Botones: propios (foto + editar) o de amistad (enviar, aceptar, mensaje, bloquear, reportar…)
  let botones = [];
  let editar = null;
  if (u.soy_yo) {
    const archivo = el("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", hidden: "" });
    archivo.addEventListener("change", async () => {
      const f = archivo.files[0];
      archivo.value = "";
      if (!f) return;
      try {
        const fotoId = await subirImagen(f, 400);
        pintarChip(await api("/api/perfil", { method: "PUT", body: { foto_id: fotoId } }));
        mostrarError("msg-app", null);
        await mostrarMuro(uid);
      } catch (e) { mostrarError("msg-app", e); }
    });
    const quitarFoto = async () => {
      try { pintarChip(await api("/api/perfil", { method: "PUT", body: { foto_id: null } })); await mostrarMuro(uid); }
      catch (e) { mostrarError("msg-app", e); }
    };
    editar = await formularioEditar(mio, uid);
    botones = [
      el("button", { type: "button", class: "mini", onclick: () => archivo.click() }, u.foto ? "Cambiar foto" : "Subir foto"),
      ...(u.foto ? [el("button", { type: "button", class: "mini sec", onclick: quitarFoto }, "Quitar foto")] : []),
      el("button", { type: "button", class: "mini sec", onclick: () => { editar.hidden = !editar.hidden; } }, "✏️ Editar perfil"),
      archivo];
  } else {
    botones = botonesAccion(u, () => {});
  }

  const cab = el("div", { class: "card muro-cab" },
    el("div", { class: "perfil-cab" }, avatar(u.nombres, false, u.foto, true),
      el("div", {}, el("h2", {}, u.nombres),
        el("p", { class: "muted" }, `${u.escuela} · ${u.facultad} · ciclo ${u.ciclo}`),
        ...(textoEstado ? [el("span", { class: `estado ${rel.estado}` }, textoEstado)] : []),
        ...(stats ? [el("p", { class: "muted" }, stats)] : []))),
    ...(u.bio ? [el("p", { class: "texto" }, u.bio)] : []),
    ...((u.intereses || []).length ? [el("div", {}, ...u.intereses.map((i) => el("span", { class: "etiqueta" }, i)))] : []),
    el("div", { class: "acciones" }, ...botones));

  const partes = [cab];
  if (editar) partes.push(editar);
  if (u.puede_ver_muro) {
    const cont = el("div");
    const vacio = u.soy_yo ? "Aún no has publicado nada. ¡Comparte algo!" : `${u.nombres.split(" ")[0]} aún no ha publicado nada.`;
    const f = feed(cont, { autorId: uid, vacio });
    if (u.soy_yo) partes.push(composer(null, f.nuevo));
    partes.push(cont);
    $("vista-perfil").replaceChildren(...partes);
    await f.cargar();
  } else {
    partes.push(el("div", { class: "card" }, el("p", { class: "muted vacio" },
      `Solo los amigos de ${u.nombres.split(" ")[0]} pueden ver sus publicaciones.`)));
    $("vista-perfil").replaceChildren(...partes);
  }
}

// Formulario de "Editar perfil" (oculto hasta presionar el boton)
async function formularioEditar(u, uid) {
  const arbol = await arbolUnidades();
  const campo = (etiqueta, control) => el("label", {}, etiqueta, control);
  const nombres = el("input", { value: u.nombres, maxlength: "80", required: "" });
  const bio = el("textarea", { maxlength: "160", placeholder: "Cuéntale a San Marcos quién eres (máx. 160 caracteres)" });
  bio.value = u.bio || "";
  const escuela = el("select", {});
  llenarEscuelas(arbol, escuela);
  escuela.value = u.escuela_id;
  const ciclo = el("input", { type: "number", min: "1", max: "12", value: String(u.ciclo) });
  const intereses = el("input", { value: (u.intereses || []).join(", "), placeholder: "deportes, música, ajedrez" });
  const form = el("form", {}, campo("Nombre completo", nombres), campo("Sobre mí", bio),
    campo("Escuela profesional", escuela), campo("Ciclo", ciclo), campo("Intereses", intereses),
    el("button", { type: "submit" }, "Guardar cambios"));
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      const nuevo = await api("/api/perfil", { method: "PUT", body: {
        nombres: nombres.value, bio: bio.value, escuela_id: escuela.value, ciclo: ciclo.value,
        intereses: intereses.value } });
      pintarChip(nuevo);
      mostrarError("msg-app", null);
      await mostrarMuro(uid);
    } catch (e) { mostrarError("msg-app", e); }
  });
  return el("div", { class: "card", hidden: "" }, el("h2", {}, "Editar perfil"), form);
}

/* ===================== Configuracion ===================== */
function cargarConfig() {
  const valor = el("strong", {}, `${fuentePx} px`);
  const rango = el("input", { type: "range", min: String(FUENTE_MIN), max: String(FUENTE_MAX), step: "1",
    value: String(fuentePx), "aria-label": "Tamaño de letra" });
  const poner = (px) => {
    px = Math.min(FUENTE_MAX, Math.max(FUENTE_MIN, px));
    aplicarFuente(px);
    rango.value = String(px);
    valor.textContent = `${px} px`;
  };
  rango.addEventListener("input", () => poner(Number(rango.value)));

  const menos = el("button", { type: "button", class: "sec mini", "aria-label": "Reducir letra", onclick: () => poner(fuentePx - 1) }, "A−");
  const mas = el("button", { type: "button", class: "sec mini", "aria-label": "Aumentar letra", onclick: () => poner(fuentePx + 1) }, "A+");
  const reset = el("button", { type: "button", class: "mini", onclick: () => poner(FUENTE_DEF) }, "Restablecer");

  const botonesTema = TEMAS.map((t) => el("button", { type: "button", class: t === temaPref ? "activo" : "",
    onclick: () => {
      aplicarTema(t);
      botonesTema.forEach((b, i) => b.classList.toggle("activo", TEMAS[i] === t));
    } }, { claro: "Claro", oscuro: "Oscuro", auto: "Automático" }[t]));

  $("vista-config").replaceChildren(
    el("div", { class: "card" }, el("h2", {}, "Apariencia"),
      el("p", { class: "muted" }, "Elige el tema de la aplicación. «Automático» sigue el modo de tu dispositivo."),
      el("div", { class: "segmento tres" }, ...botonesTema)),
    el("div", { class: "card" }, el("h2", {}, "Tamaño de letra"),
      el("p", { class: "muted" }, "Ajusta el tamaño del texto de toda la aplicación. Se guarda en este navegador."),
      el("div", { class: "config-fila" }, menos, rango, mas, valor),
      el("div", { class: "config-fila" }, reset),
      el("div", { class: "config-muestra" },
        el("strong", {}, "Así se ve tu texto"),
        el("p", {}, "Bienvenido a LogKeate, la red social de los sanmarquinos."))));
}

iniciar();