import math
import os
import re
import threading
import time
from datetime import datetime, timezone, timedelta
from functools import wraps
from urllib.parse import quote

from bson import ObjectId
from bson.binary import Binary
from bson.errors import InvalidId
from flask import Flask, Response, jsonify, request, session, send_from_directory
from pymongo.errors import DuplicateKeyError
from werkzeug.security import generate_password_hash, check_password_hash

from db import db, crear_indices
import servicios
from servicios import Conflicto
from dominio import validacion, busqueda, conjuntos, grafo, arboles, visibilidad
from dominio.solicitud_fsm import Ev, E, TransicionInvalida
from dominio import solicitud_fsm
app = Flask(__name__, static_folder="static", static_url_path="/static")
app.secret_key = os.getenv("SECRET_KEY", "dev-no-usar-en-produccion")
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=os.getenv("APP_ENV") == "production",
    PERMANENT_SESSION_LIFETIME=timedelta(days=7),
    MAX_CONTENT_LENGTH=6 * 1024 * 1024,   # tope global (imagenes 2 MB, archivos 5 MB)
)

# Compresion de respuestas (si Flask-Compress no esta instalado, la app sigue funcionando)
try:
    from flask_compress import Compress
    Compress(app)
except ImportError:
    pass

threading.Thread(target=crear_indices, daemon=True).start()

# ---------- utilidades ----------
class ErrorApi(Exception):
    def __init__(self, msg, code=400):
        self.msg, self.code = msg, code


@app.errorhandler(ErrorApi)
def _err(e):
    return jsonify(error=e.msg), e.code


def oid(s):
    try:
        return ObjectId(s)
    except (InvalidId, TypeError):
        raise ErrorApi("Identificador invalido", 400)


# ---------- suspension de cuentas por reportes ----------
REPORTES_LIMITE = 5          # cuentas distintas que deben reportar
DIAS_SUSPENSION = 5          # duracion de la suspension
MOTIVOS_REPORTE = {"spam", "acoso", "suplantacion", "contenido_inapropiado", "otro"}
LIMA = timezone(timedelta(hours=-5))   # Peru no usa horario de verano


def suspension_activa(u):
    """Devuelve la fecha de fin de la suspension si sigue vigente, o None."""
    h = (u or {}).get("suspendido_hasta")
    if not h:
        return None
    if h.tzinfo is None:                 # MongoDB devuelve fechas UTC sin zona
        h = h.replace(tzinfo=timezone.utc)
    return h if h > datetime.now(timezone.utc) else None


def msg_suspension(h):
    return ("Tu cuenta está suspendida hasta el " + h.astimezone(LIMA).strftime("%d/%m/%Y %H:%M")
            + " (hora de Lima) por acumular reportes.")


# Cache corto del estado de suspension: evita una consulta a la BD en CADA peticion.
# Con 1 worker (ver Procfile) la suspension se aplica al instante (se invalida en reportar()).
_CACHE_USR = {}      # uid -> (momento, doc)
TTL_USR = 30


def usuario_sesion(uid):
    t = time.monotonic()
    c = _CACHE_USR.get(uid)
    if c and t - c[0] < TTL_USR:
        return c[1]
    u = db.users.find_one({"_id": ObjectId(uid)}, {"suspendido_hasta": 1})
    _CACHE_USR[uid] = (t, u)
    return u


def login_required(f):
    @wraps(f)
    def w(*a, **k):
        if "uid" not in session:
            raise ErrorApi("Debes iniciar sesion", 401)
        u = usuario_sesion(session["uid"])
        if not u:
            session.clear()
            raise ErrorApi("Debes iniciar sesion", 401)
        h = suspension_activa(u)
        if h:                            # suspendida con la sesion abierta: se cierra al instante
            session.clear()
            raise ErrorApi(msg_suspension(h), 403)
        return f(*a, **k)
    return w


def yo():
    return ObjectId(session["uid"])


def datos():
    if request.content_length and request.content_length > 64 * 1024:
        raise ErrorApi("Solicitud demasiado grande", 413)
    d = request.get_json(silent=True)
    if not isinstance(d, dict):
        raise ErrorApi("Se esperaba JSON")
    return d


def lista_texto(v, normalizar):
    if isinstance(v, str):
        v = v.split(",")
    if not isinstance(v, list):
        return []
    return sorted({normalizar(str(x).strip()) for x in v if str(x).strip()})[:30]


def publico(u, rel=None):
    out = {"id": str(u["_id"]), "nombres": u["nombres"], "facultad": u.get("facultad"),
           "escuela": u.get("escuela"), "ciclo": u.get("ciclo"), "intereses": u.get("intereses", []),
           "bio": u.get("bio", ""), "foto": str(u["foto_id"]) if u.get("foto_id") else None}
    if rel is not None:
        out["relacion"] = rel
    return out


def reportes_mios():
    """{id de la cuenta que reporte: 'activo' | 'cerrado'}. 'activo' se puede cancelar; 'cerrado' ya se uso en una suspension."""
    return {r["reportado"]: ("activo" if r.get("activo") else "cerrado")
            for r in db.reports.find({"reportante": yo()}, {"reportado": 1, "activo": 1})}


def resumen_relacion(me, doc, otro_id=None, reportes=None):
    base = {"reporte": (reportes or {}).get(otro_id)}
    if not doc:
        return {"estado": "INEXISTENTE", **base}
    return {"estado": doc["estado"], "emisor_soy_yo": doc["emisor"] == me,
            "bloqueado_por_mi": doc.get("bloqueado_por") == me, **base}


# huella y codigo son datos internos: nunca salen en las respuestas de la API
# (suspendido_hasta tambien es privado)
PROY = {"pass_hash": 0, "email": 0, "huella": 0, "codigo": 0, "suspendido_hasta": 0}


# ---------- paginas ----------
@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


# ---------- autenticacion (logica proposicional + relacion de equivalencia) ----------
@app.post("/api/registro")
def registro():
    d = datos()
    email = validacion.normalizar_correo(d.get("email", ""))
    password = str(d.get("password", ""))
    existe = servicios.correo_ya_registrado(email)
    if not validacion.correo_institucional(email):
        raise ErrorApi("Solo se permiten correos @unmsm.edu.pe")
    if not validacion.password_valida(password):
        raise ErrorApi("La contrasena debe tener 8+ caracteres, letras y numeros")
    if not validacion.registro_valido(email, password, existe):
        raise ErrorApi("Ese correo ya esta registrado", 409)

    nombres = str(d.get("nombres", "")).strip()[:80]
    if len(nombres) < 2:
        raise ErrorApi("Nombre requerido")
    try:
        ciclo = int(d.get("ciclo"))
    except (TypeError, ValueError):
        raise ErrorApi("Ciclo invalido")
    if not 1 <= ciclo <= 12:
        raise ErrorApi("Ciclo debe estar entre 1 y 12")
    escuela = db.academic_units.find_one({"_id": str(d.get("escuela_id")), "tipo": "escuela"})
    if not escuela:
        raise ErrorApi("Escuela invalida")
    facultad = db.academic_units.find_one({"_id": escuela["parent_id"]})

    # Una persona = una cuenta: misma clase de equivalencia (nombre canonico + escuela) o mismo codigo
    codigo = str(d.get("codigo", "")).strip()
    if not validacion.codigo_valido(codigo):
        raise ErrorApi("El codigo de estudiante debe tener 8 digitos")
    huella = validacion.huella_identidad(nombres, escuela["_id"])
    if servicios.identidad_ya_registrada(huella, codigo):
        raise ErrorApi("Ya existe una cuenta para esta persona", 409)

    try:
        r = db.users.insert_one({
            "email": email, "pass_hash": generate_password_hash(password),
            "nombres": nombres, "escuela_id": escuela["_id"], "escuela": escuela["nombre"],
            "facultad_id": facultad["_id"], "facultad": facultad.get("sigla", facultad["nombre"]),
            "ciclo": ciclo,
            "huella": huella, "codigo": codigo,
            "intereses": lista_texto(d.get("intereses", []), str.lower),
            "creado": datetime.now(timezone.utc),
        })
    except DuplicateKeyError:
        raise ErrorApi("Ya existe una cuenta con esos datos", 409)
    session.clear()
    session["uid"] = str(r.inserted_id)
    session.permanent = True
    return jsonify(ok=True), 201


@app.post("/api/login")
def login():
    d = datos()
    crudo = str(d.get("email", "")).strip().lower()
    u = db.users.find_one({"email": {"$in": [validacion.normalizar_correo(crudo), crudo]}})
    if not u or not check_password_hash(u["pass_hash"], str(d.get("password", ""))):
        raise ErrorApi("Credenciales incorrectas", 401)
    h = suspension_activa(u)             # se revisa DESPUES de la contrasena para no revelar cuentas
    if h:
        raise ErrorApi(msg_suspension(h), 403)
    session.clear()
    session["uid"] = str(u["_id"])
    session.permanent = True
    return jsonify(ok=True)


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify(ok=True)


@app.get("/api/me")
@login_required
def me():
    u = db.users.find_one({"_id": yo()}, PROY)
    return jsonify({**publico(u), "escuela_id": u.get("escuela_id")})


@app.put("/api/perfil")
@login_required
def editar_perfil():
    """Edita solo los campos enviados. El correo y la contrasena no se cambian aqui."""
    d = datos()
    uid = yo()
    poner, quitar = {}, {}
    if "nombres" in d:
        n = " ".join(str(d["nombres"]).split())[:80]
        if len(n) < 2:
            raise ErrorApi("El nombre debe tener al menos 2 caracteres")
        poner["nombres"] = n
    if "bio" in d:
        poner["bio"] = str(d["bio"]).strip()[:160]
    if "ciclo" in d:
        try:
            ciclo = int(d["ciclo"])
        except (TypeError, ValueError):
            raise ErrorApi("Ciclo invalido")
        if not 1 <= ciclo <= 12:
            raise ErrorApi("Ciclo debe estar entre 1 y 12")
        poner["ciclo"] = ciclo
    if d.get("escuela_id"):
        esc = db.academic_units.find_one({"_id": str(d["escuela_id"]), "tipo": "escuela"})
        if not esc:
            raise ErrorApi("Escuela invalida")
        fac = db.academic_units.find_one({"_id": esc["parent_id"]})
        poner.update(escuela_id=esc["_id"], escuela=esc["nombre"],
                     facultad_id=fac["_id"], facultad=fac.get("sigla", fac["nombre"]))
    if "intereses" in d:
        poner["intereses"] = lista_texto(d["intereses"], str.lower)
    if "foto_id" in d:
        actual = (db.users.find_one({"_id": uid}, {"foto_id": 1}) or {}).get("foto_id")
        if d["foto_id"]:
            nueva = oid(d["foto_id"])
            if not db.images.find_one({"_id": nueva, "owner": uid}, {"_id": 1}):
                raise ErrorApi("Imagen invalida")
            poner["foto_id"] = nueva
        else:
            nueva = None
            quitar["foto_id"] = ""
        if actual and actual != nueva:
            db.images.delete_one({"_id": actual, "owner": uid})      # no dejar fotos viejas huerfanas
    # Cambiar nombre o escuela cambia la clase de equivalencia: no se puede evadir la regla editando el perfil
    if "nombres" in poner or "escuela_id" in poner:
        actual_u = db.users.find_one({"_id": uid}, {"nombres": 1, "escuela_id": 1})
        h = validacion.huella_identidad(poner.get("nombres", actual_u["nombres"]),
                                        poner.get("escuela_id", actual_u.get("escuela_id")))
        if servicios.identidad_ya_registrada(h, excepto=uid):
            raise ErrorApi("Ya existe una cuenta con ese nombre en esa escuela", 409)
        poner["huella"] = h
    if not poner and not quitar:
        raise ErrorApi("No hay cambios para guardar")
    try:
        db.users.update_one({"_id": uid}, {k: v for k, v in (("$set", poner), ("$unset", quitar)) if v})
    except DuplicateKeyError:
        raise ErrorApi("Ya existe una cuenta con ese nombre en esa escuela", 409)
    if "nombres" in poner:                      # las publicaciones, comentarios e historias guardan una copia del nombre
        db.posts.update_many({"autor": uid}, {"$set": {"autor_nombre": poner["nombres"]}})
        db.comments.update_many({"autor": uid}, {"$set": {"autor_nombre": poner["nombres"]}})
        db.stories.update_many({"autor": uid}, {"$set": {"autor_nombre": poner["nombres"]}})
        db.story_comments.update_many({"autor": uid}, {"$set": {"autor_nombre": poner["nombres"]}})
    return me()


# ---------- muro personal ----------
@app.get("/api/perfiles/<uid>")
@login_required
def ver_perfil(uid):
    """Datos del muro personal. Las publicaciones se piden aparte: /api/posts?autor=<id>."""
    otro = oid(uid)
    u = db.users.find_one({"_id": otro}, PROY)
    if not u:
        raise ErrorApi("Usuario no encontrado", 404)
    me_id = yo()
    soy_yo = otro == me_id
    doc = None if soy_yo else db.friend_requests.find_one({"par": servicios.clave_par(me_id, otro)})
    if doc and doc["estado"] == "BLOQUEADA" and doc.get("bloqueado_por") != me_id:
        raise ErrorApi("Usuario no encontrado", 404)       # si te bloqueo, no existe para ti
    amigos_otro = servicios.vecinos(otro)
    puede = visibilidad.puede_ver_muro(me_id, otro, amigos_otro)
    out = publico(u, None if soy_yo else resumen_relacion(me_id, doc, otro, reportes_mios()))
    out.update(soy_yo=soy_yo, puede_ver_muro=puede,
               n_amigos=len(amigos_otro) if puede else None,
               n_posts=db.posts.count_documents({"autor": otro, "grupo_id": {"$exists": False}}) if puede else None)
    return jsonify(out)


# ---------- buscador (algebra de Boole) ----------
@app.post("/api/buscar")
@login_required
def buscar():
    d = datos()
    try:
        consulta = busqueda.compilar(d.get("filtro"))
    except busqueda.FiltroInvalido as e:
        raise ErrorApi(str(e))
    yo_id = yo()
    rels = servicios.relaciones_con(yo_id)
    bloqueadores = [ObjectId(k) for k, v in rels.items()
                    if v["estado"] == "BLOQUEADA" and v.get("bloqueado_por") != yo_id]
    q = {"$and": [consulta, {"_id": {"$ne": yo_id}}, {"_id": {"$nin": bloqueadores}}]}
    reps = reportes_mios()
    res = [publico(u, resumen_relacion(yo_id, rels.get(str(u["_id"])), u["_id"], reps))
           for u in db.users.find(q, PROY).limit(50)]
    return jsonify(resultados=res, consulta_mongo=consulta)


# ---------- conjuntos ----------
@app.get("/api/intereses-comunes/<otro>")
@login_required
def intereses_comunes(otro):
    a = db.users.find_one({"_id": yo()})
    b = db.users.find_one({"_id": oid(otro)})
    if not b:
        raise ErrorApi("Usuario no encontrado", 404)
    ia, ib = a.get("intereses", []), b.get("intereses", [])
    return jsonify(
        otro=b["nombres"],
        interseccion=sorted(conjuntos.interseccion(ia, ib)),
        union=sorted(conjuntos.union(ia, ib)),
        solo_mios=sorted(conjuntos.diferencia(ia, ib)),
        jaccard=round(conjuntos.jaccard(ia, ib), 3),
    )


# ---------- amistades (automata + grafo) ----------
@app.post("/api/amistad/<otro>/<evento>")
@login_required
def amistad(otro, evento):
    otro_id = oid(otro)
    if otro_id == yo():
        raise ErrorApi("No puedes relacionarte contigo mismo")
    if not db.users.find_one({"_id": otro_id}, {"_id": 1}):
        raise ErrorApi("Usuario no encontrado", 404)
    try:
        ev = Ev(evento)
    except ValueError:
        raise ErrorApi("Evento desconocido")
    try:
        nuevo = servicios.aplicar_evento(yo(), otro_id, ev)
    except TransicionInvalida as e:
        raise ErrorApi(str(e), 409)
    except Conflicto as e:
        raise ErrorApi(str(e), 409)
    return jsonify(estado=nuevo.value)


@app.get("/api/amigos")
@login_required
def amigos():
    me_id = yo()
    rels = servicios.relaciones_con(me_id)
    reps = reportes_mios()
    ids = [ObjectId(k) for k in rels]
    users = {str(u["_id"]): u for u in db.users.find({"_id": {"$in": ids}}, PROY)}
    out = {"amigos": [], "recibidas": [], "enviadas": [], "bloqueados": []}
    for k, d in rels.items():
        u = users.get(k)
        if not u:
            continue
        p = publico(u, resumen_relacion(me_id, d, u["_id"], reps))
        if d["estado"] == "ACEPTADA":
            out["amigos"].append(p)
        elif d["estado"] == "PENDIENTE":
            out["enviadas" if d["emisor"] == me_id else "recibidas"].append(p)
        elif d["estado"] == "BLOQUEADA" and d.get("bloqueado_por") == me_id:
            out["bloqueados"].append(p)
    return jsonify(out)


@app.get("/api/grados/<otro>")
@login_required
def grados(otro):
    destino = oid(otro)
    d = db.users.find_one({"_id": destino}, {"nombres": 1})
    if not d:
        raise ErrorApi("Usuario no encontrado", 404)
    ady = servicios.grafo_amistades()
    dist, camino = grafo.grados_de_separacion(yo(), destino, lambda v: ady.get(v, ()), max_prof=6)
    if dist is None:
        return jsonify(distancia=None, camino=[], mensaje="Sin conexion (hasta 6 grados)")
    nombres = {u["_id"]: u["nombres"] for u in db.users.find({"_id": {"$in": camino}}, {"nombres": 1})}
    return jsonify(distancia=dist, camino=[nombres.get(i, "?") for i in camino])

@app.get("/api/automata")
@login_required
def automata():
    """Expone M = (Q, Sigma, delta, q0, F) tal cual esta en el dominio (fuente unica de verdad)."""
    return jsonify(
        Q=[e.value for e in E], Sigma=[e.value for e in Ev], q0=solicitud_fsm.Q0.value,
        F=[e.value for e in solicitud_fsm.F],
        delta=[{"de": q.value, "evento": a.value, "a": r.value} for (q, a), r in solicitud_fsm.DELTA.items()])


@app.get("/api/grafo/resumen")
@login_required
def grafo_resumen():
    """G = (V, E) de toda la red + comprobacion del lema del apreton de manos."""
    aristas = list(db.friendships.find({}, {"u": 1, "v": 1}))
    grados = {}
    for a in aristas:
        grados[a["u"]] = grados.get(a["u"], 0) + 1
        grados[a["v"]] = grados.get(a["v"], 0) + 1
    n_v = db.users.count_documents({})
    mis_amigos = len(servicios.vecinos(yo()))
    return jsonify(
        V=n_v, E=len(aristas), suma_grados=sum(grados.values()),
        apreton_de_manos=grafo.verificar_apreton_de_manos(list(grados.values()), len(aristas)),
        grado_maximo=max(grados.values(), default=0), mi_grado=mis_amigos,
        grado_impar=sum(1 for g in grados.values() if g % 2))
# ---------- arboles ----------
_ARBOL = {"t": 0.0, "v": None}


@app.get("/api/unidades-publicas")
def unidades_publicas():
    """El formulario de registro necesita las escuelas antes de iniciar sesion. El arbol casi nunca cambia: se cachea."""
    if _ARBOL["v"] is None or time.monotonic() - _ARBOL["t"] > 3600:
        _ARBOL.update(t=time.monotonic(), v=arboles.construir_arbol_unidades(list(db.academic_units.find())))
    r = jsonify(_ARBOL["v"])
    r.headers["Cache-Control"] = "public, max-age=3600"
    return r


# ---------- imagenes (se guardan en MongoDB: no dependen del disco del hosting) ----------
MAX_IMG = 2 * 1024 * 1024
FIRMAS = ((b"\x89PNG\r\n\x1a\n", "image/png"), (b"\xff\xd8\xff", "image/jpeg"),
          (b"GIF87a", "image/gif"), (b"GIF89a", "image/gif"))


def tipo_imagen(b: bytes):
    """Detecta el formato por sus primeros bytes (no confia en la extension del archivo)."""
    for firma, mime in FIRMAS:
        if b.startswith(firma):
            return mime
    return "image/webp" if b[:4] == b"RIFF" and b[8:12] == b"WEBP" else None


@app.post("/api/imagenes")
@login_required
def subir_imagen():
    f = request.files.get("imagen")
    data = f.read(MAX_IMG + 1) if f else b""
    if not data:
        raise ErrorApi("Elige una imagen")
    if len(data) > MAX_IMG:
        raise ErrorApi("La imagen no puede pasar de 2 MB", 413)
    mime = tipo_imagen(data)
    if not mime:
        raise ErrorApi("Formato no permitido (usa PNG, JPG, GIF o WEBP)")
    r = db.images.insert_one({"owner": yo(), "mime": mime, "data": Binary(data), "creado": datetime.now(timezone.utc)})
    return jsonify(id=str(r.inserted_id)), 201


@app.get("/api/imagenes/<img_id>")
@login_required
def ver_imagen(img_id):
    im = db.images.find_one({"_id": oid(img_id)})
    if not im:
        raise ErrorApi("Imagen no encontrada", 404)
    # Una imagen nunca cambia de contenido para el mismo id: se puede cachear mucho tiempo
    return Response(bytes(im["data"]), mimetype=im["mime"],
                    headers={"Cache-Control": "private, max-age=604800, immutable", "X-Content-Type-Options": "nosniff"})


# ---------- archivos adjuntos (posts, grupos y mensajes) ----------
MAX_ARCHIVO = 5 * 1024 * 1024
EXT_ARCHIVO = {"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "zip", "rar", "7z",
               "odt", "ods", "odp", "py", "java", "ipynb", "md", "rtf"}


def limpiar_nombre(n):
    n = os.path.basename(str(n or "").replace("\\", "/"))
    return re.sub(r'[\x00-\x1f"<>|*?:]', "", n).strip()[:100]


@app.post("/api/archivos")
@login_required
def subir_archivo():
    f = request.files.get("archivo")
    if not f:
        raise ErrorApi("Elige un archivo")
    nombre = limpiar_nombre(f.filename)
    ext = nombre.rsplit(".", 1)[-1].lower() if "." in nombre else ""
    if ext not in EXT_ARCHIVO:
        raise ErrorApi("Tipo de archivo no permitido (PDF, Office, TXT, CSV, ZIP, código…)")
    data = f.read(MAX_ARCHIVO + 1)
    if not data:
        raise ErrorApi("El archivo esta vacio")
    if len(data) > MAX_ARCHIVO:
        raise ErrorApi("El archivo no puede pasar de 5 MB", 413)
    ahora = datetime.now(timezone.utc)
    r = db.files.insert_one({"owner": yo(), "nombre": nombre, "tam": len(data), "data": Binary(data),
                             "creado": ahora, "expira": ahora + timedelta(hours=2)})   # se quita al adjuntarlo
    return jsonify(id=str(r.inserted_id), nombre=nombre, tam=len(data)), 201


def tomar_archivo(valor):
    """Valida que el archivo sea mio y no se haya usado, y lo 'fija' (quita la caducidad)."""
    fid = oid(valor)
    f = db.files.find_one({"_id": fid, "owner": yo(), "expira": {"$exists": True}}, {"nombre": 1, "tam": 1})
    if not f:
        raise ErrorApi("Archivo invalido o ya usado")
    db.files.update_one({"_id": fid}, {"$unset": {"expira": ""}})
    return f


def puede_ver_archivo(f):
    """Dueño; o quien pueda ver la publicacion que lo contiene; o participante del chat donde se envio."""
    me_id = yo()
    if f["owner"] == me_id:
        return True
    p = db.posts.find_one({"archivo_id": f["_id"]})
    if p:
        try:
            acceso_post(p)
            return True
        except ErrorApi:
            return False
    m = db.messages.find_one({"archivo_id": f["_id"]}, {"emisor": 1, "receptor": 1})
    return bool(m and me_id in (m["emisor"], m["receptor"]))


@app.get("/api/archivos/<fid>")
@login_required
def bajar_archivo(fid):
    f = db.files.find_one({"_id": oid(fid)})
    if not f:
        raise ErrorApi("Archivo no encontrado", 404)
    if not puede_ver_archivo(f):
        raise ErrorApi("No tienes acceso a este archivo", 403)
    # Siempre como descarga y sin tipo real: un .html o .svg subido nunca se ejecuta en el sitio
    return Response(bytes(f["data"]), mimetype="application/octet-stream",
                    headers={"Content-Disposition": "attachment; filename*=UTF-8''" + quote(f["nombre"]),
                             "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600"})


# ---------- publicaciones, comentarios (arbol) y me gusta ----------
def acceso_post(p):
    """Grupo: solo miembros. Muro general: solo el autor o sus amigos."""
    g = p.get("grupo_id")
    if g:
        if not db.group_members.find_one({"grupo_id": g, "user": yo()}, {"_id": 1}):
            raise ErrorApi("Solo los miembros del grupo pueden ver esto", 403)
        return
    autor = p.get("autor")
    if autor != yo() and autor not in servicios.vecinos(yo()):
        raise ErrorApi("Solo puedes ver publicaciones tuyas o de tus amigos", 403)


def fotos_de(ids):
    """{id de usuario: id de su foto de perfil} solo para quienes tienen foto."""
    return {u["_id"]: str(u["foto_id"]) for u in
            db.users.find({"_id": {"$in": list(set(ids))}, "foto_id": {"$exists": True}}, {"foto_id": 1})}


def likes_de(tipo, ids):
    """Cada 'me gusta' es un par (usuario, objeto): una relacion usuario -> objeto sin repeticiones."""
    cuenta = {d["_id"]: d["n"] for d in db.likes.aggregate([
        {"$match": {"tipo": tipo, "obj": {"$in": ids}}}, {"$group": {"_id": "$obj", "n": {"$sum": 1}}}])}
    mios = {d["obj"] for d in db.likes.find({"tipo": tipo, "obj": {"$in": ids}, "user": yo()}, {"obj": 1})}
    return cuenta, mios


def serializar_posts(docs):
    """Una sola consulta por tipo de dato (likes, fotos, comentarios) para TODAS las publicaciones."""
    me_id = yo()
    ids = [p["_id"] for p in docs]
    cuenta, mios = likes_de("post", ids)
    fotos = fotos_de([p["autor"] for p in docs])
    n_com = {d["_id"]: d["n"] for d in db.comments.aggregate([
        {"$match": {"post_id": {"$in": ids}}}, {"$group": {"_id": "$post_id", "n": {"$sum": 1}}}])}
    return [{"id": str(p["_id"]), "autor": p["autor_nombre"], "autor_id": str(p["autor"]),
             "autor_foto": fotos.get(p["autor"]), "texto": p.get("texto", ""),
             "imagen": str(p["imagen_id"]) if p.get("imagen_id") else None,
             "archivo": ({"id": str(p["archivo_id"]), "nombre": p.get("archivo_nombre", ""),
                          "tam": p.get("archivo_tam", 0)} if p.get("archivo_id") else None),
             "fecha": p["creado"].isoformat(), "likes": cuenta.get(p["_id"], 0),
             "yo_like": p["_id"] in mios, "mio": p["autor"] == me_id,
             "n_comentarios": n_com.get(p["_id"], 0)} for p in docs]


@app.get("/api/posts")
@login_required
def posts():
    """Paginado por cursor: ?limite=10&antes=<id de la ultima publicacion vista>."""
    g, a = request.args.get("grupo"), request.args.get("autor")
    try:
        limite = min(max(int(request.args.get("limite", 10)), 1), 30)
    except ValueError:
        limite = 10
    if g:
        gid = oid(g)
        acceso_post({"grupo_id": gid})
        filtro = {"grupo_id": gid}
    elif a:
        # Muro personal: solo el dueño y sus amigos; nunca las publicaciones de grupos
        aid = oid(a)
        if not visibilidad.puede_ver_muro(yo(), aid, servicios.vecinos(aid)):
            raise ErrorApi("Solo puedes ver las publicaciones de tus amigos", 403)
        filtro = {"grupo_id": {"$exists": False}, "autor": aid}
    else:
        # Muro general: solo mis publicaciones y las de mis amigos, sin las de grupos
        permitidos = servicios.vecinos(yo()) + [yo()]
        filtro = {"grupo_id": {"$exists": False}, "autor": {"$in": permitidos}}
    if request.args.get("antes"):
        filtro["_id"] = {"$lt": oid(request.args["antes"])}
    docs = list(db.posts.find(filtro).sort("_id", -1).limit(limite + 1))
    return jsonify(posts=serializar_posts(docs[:limite]), hay_mas=len(docs) > limite)


@app.post("/api/posts")
@login_required
def crear_post():
    d = datos()
    texto = str(d.get("texto", "")).strip()
    img = None
    if d.get("imagen_id"):
        img = oid(d["imagen_id"])
        if not db.images.find_one({"_id": img, "owner": yo()}, {"_id": 1}):
            raise ErrorApi("Imagen invalida")
    if len(texto) > 1000 or (not texto and not img and not d.get("archivo_id")):
        raise ErrorApi("Escribe algo (maximo 1000 caracteres) o agrega una imagen o archivo")
    u = db.users.find_one({"_id": yo()}, {"nombres": 1})
    doc = {"autor": u["_id"], "autor_nombre": u["nombres"], "texto": texto, "creado": datetime.now(timezone.utc)}
    if img:
        doc["imagen_id"] = img
    if d.get("grupo_id"):
        doc["grupo_id"] = oid(d["grupo_id"])
        acceso_post(doc)
    if d.get("archivo_id"):                      # al final: solo se "fija" si todo lo demas es valido
        a = tomar_archivo(d["archivo_id"])
        doc.update(archivo_id=a["_id"], archivo_nombre=a["nombre"], archivo_tam=a["tam"])
    db.posts.insert_one(doc)                     # insert_one agrega doc["_id"]
    return jsonify(serializar_posts([doc])[0]), 201


@app.delete("/api/posts/<post_id>")
@login_required
def borrar_post(post_id):
    """Solo el autor puede eliminar su publicacion. Se borran tambien sus comentarios, likes, imagen y archivo."""
    pid = oid(post_id)
    p = db.posts.find_one({"_id": pid})
    if not p:
        raise ErrorApi("Publicacion no encontrada", 404)
    if p["autor"] != yo():
        raise ErrorApi("Solo el autor puede eliminar su publicacion", 403)
    ids_com = [c["_id"] for c in db.comments.find({"post_id": pid}, {"_id": 1})]
    if ids_com:
        db.likes.delete_many({"tipo": "comment", "obj": {"$in": ids_com}})
        db.comments.delete_many({"post_id": pid})
    db.likes.delete_many({"tipo": "post", "obj": pid})
    if p.get("imagen_id"):
        db.images.delete_one({"_id": p["imagen_id"], "owner": yo()})
    if p.get("archivo_id"):
        db.files.delete_one({"_id": p["archivo_id"]})
    db.posts.delete_one({"_id": pid})
    return jsonify(ok=True)


@app.get("/api/posts/<post_id>/comentarios")
@login_required
def comentarios(post_id):
    p = db.posts.find_one({"_id": oid(post_id)})
    if not p:
        raise ErrorApi("Publicacion no encontrada", 404)
    acceso_post(p)
    docs = list(db.comments.find({"post_id": p["_id"]}))
    cuenta, mios = likes_de("comment", [c["_id"] for c in docs])
    fotos = fotos_de([c["autor"] for c in docs])
    return jsonify(arboles.construir_arbol_comentarios(docs, cuenta, mios, fotos))


@app.post("/api/posts/<post_id>/comentarios")
@login_required
def comentar(post_id):
    pid = oid(post_id)
    d = datos()
    texto = str(d.get("texto", "")).strip()
    if not 1 <= len(texto) <= 500:
        raise ErrorApi("El comentario debe tener entre 1 y 500 caracteres")
    p = db.posts.find_one({"_id": pid})
    if not p:
        raise ErrorApi("Publicacion no encontrada", 404)
    acceso_post(p)
    padre = None
    if d.get("parent_id"):
        padre = oid(d["parent_id"])
        if not db.comments.find_one({"_id": padre, "post_id": pid}, {"_id": 1}):
            raise ErrorApi("Comentario padre invalido", 400)
    u = db.users.find_one({"_id": yo()}, {"nombres": 1})
    db.comments.insert_one({"post_id": pid, "parent_id": padre, "autor": u["_id"],
                            "autor_nombre": u["nombres"], "texto": texto,
                            "creado": datetime.now(timezone.utc)})
    return jsonify(ok=True), 201


@app.post("/api/likes/<tipo>/<obj_id>")
@login_required
def like(tipo, obj_id):
    """Alterna el 'me gusta' del usuario sobre una publicacion o un comentario."""
    if tipo not in ("post", "comment"):
        raise ErrorApi("Tipo invalido")
    o = oid(obj_id)
    obj = db.posts.find_one({"_id": o}) if tipo == "post" else db.comments.find_one({"_id": o})
    if not obj:
        raise ErrorApi("No encontrado", 404)
    acceso_post(obj if tipo == "post" else (db.posts.find_one({"_id": obj["post_id"]}) or {}))
    clave = {"tipo": tipo, "obj": o, "user": yo()}
    if db.likes.delete_one(clave).deleted_count:
        liked = False
    else:
        try:
            db.likes.insert_one({**clave, "creado": datetime.now(timezone.utc)})
        except DuplicateKeyError:
            pass
        liked = True
    return jsonify(liked=liked, total=db.likes.count_documents({"tipo": tipo, "obj": o}))


# ---------- historias (duran 24 horas; las ven yo y mis amigos) ----------
HORAS_HISTORIA = 24
REACCIONES = ("\u2764\ufe0f", "\U0001F602", "\U0001F62E", "\U0001F622", "\U0001F44F", "\U0001F525")
_ultima_limpieza = 0.0


def limpiar_historias_vencidas():
    """Respaldo del indice TTL: borra al instante lo vencido (historias, comentarios, reacciones e imagenes).
    Se ejecuta como maximo una vez por minuto (el indice TTL ya hace el trabajo principal)."""
    global _ultima_limpieza
    if time.monotonic() - _ultima_limpieza < 60:
        return
    _ultima_limpieza = time.monotonic()
    ahora = datetime.now(timezone.utc)
    vencidas = list(db.stories.find({"expira": {"$lte": ahora}}, {"imagen_id": 1}))
    if vencidas:
        ids = [s["_id"] for s in vencidas]
        db.story_comments.delete_many({"historia_id": {"$in": ids}})
        db.story_reactions.delete_many({"historia_id": {"$in": ids}})
        db.images.delete_many({"_id": {"$in": [s["imagen_id"] for s in vencidas]}})
        db.stories.delete_many({"_id": {"$in": ids}})
    db.images.delete_many({"expira": {"$lte": ahora}})      # imagenes de historias que ya no tienen documento


@app.get("/api/historias")
@login_required
def historias():
    """Historias vigentes agrupadas por autor: primero las mias, luego las de mis amigos."""
    limpiar_historias_vencidas()
    me_id = yo()
    permitidos = servicios.vecinos(me_id) + [me_id]
    docs = list(db.stories.find({"autor": {"$in": permitidos},
                                 "expira": {"$gt": datetime.now(timezone.utc)}}).sort("creado", 1))
    fotos = fotos_de([s["autor"] for s in docs])
    por_autor = {}
    for s in docs:
        g = por_autor.setdefault(s["autor"], {
            "autor_id": str(s["autor"]), "autor": s["autor_nombre"], "autor_foto": fotos.get(s["autor"]),
            "mio": s["autor"] == me_id, "historias": []})
        g["historias"].append({"id": str(s["_id"]), "imagen": str(s["imagen_id"]),
                               "texto": s.get("texto", ""), "fecha": s["creado"].isoformat()})
    return jsonify(sorted(por_autor.values(), key=lambda g: (not g["mio"], g["autor"].lower())))


@app.post("/api/historias")
@login_required
def crear_historia():
    d = datos()
    if not d.get("imagen_id"):
        raise ErrorApi("Elige una imagen para tu historia")
    img = oid(d["imagen_id"])
    if not db.images.find_one({"_id": img, "owner": yo()}, {"_id": 1}):
        raise ErrorApi("Imagen invalida")
    texto = str(d.get("texto", "")).strip()[:150]
    u = db.users.find_one({"_id": yo()}, {"nombres": 1})
    ahora = datetime.now(timezone.utc)
    expira = ahora + timedelta(hours=HORAS_HISTORIA)
    db.images.update_one({"_id": img}, {"$set": {"expira": expira}})     # la imagen tambien caduca (indice TTL)
    db.stories.insert_one({"autor": u["_id"], "autor_nombre": u["nombres"], "imagen_id": img,
                           "texto": texto, "creado": ahora, "expira": expira})
    return jsonify(ok=True), 201


@app.delete("/api/historias/<sid>")
@login_required
def borrar_historia(sid):
    s = db.stories.find_one({"_id": oid(sid)})
    if not s:
        raise ErrorApi("Historia no encontrada", 404)
    if s["autor"] != yo():
        raise ErrorApi("Solo el autor puede eliminar su historia", 403)
    db.story_comments.delete_many({"historia_id": s["_id"]})
    db.story_reactions.delete_many({"historia_id": s["_id"]})
    db.stories.delete_one({"_id": s["_id"]})
    db.images.delete_one({"_id": s["imagen_id"], "owner": yo()})
    return jsonify(ok=True)


def historia_visible(sid):
    """La historia debe seguir vigente y ser mia o de un amigo."""
    s = db.stories.find_one({"_id": oid(sid), "expira": {"$gt": datetime.now(timezone.utc)}})
    if not s:
        raise ErrorApi("Historia no encontrada o ya expiro", 404)
    if s["autor"] != yo() and s["autor"] not in servicios.vecinos(yo()):
        raise ErrorApi("Solo puedes ver historias tuyas o de tus amigos", 403)
    return s


def interacciones_historia(s):
    cuenta = {d["_id"]: d["n"] for d in db.story_reactions.aggregate([
        {"$match": {"historia_id": s["_id"]}}, {"$group": {"_id": "$emoji", "n": {"$sum": 1}}}])}
    mia = db.story_reactions.find_one({"historia_id": s["_id"], "user": yo()}, {"emoji": 1})
    coms = list(db.story_comments.find({"historia_id": s["_id"]}).sort("creado", 1).limit(100))
    return {"reacciones": cuenta, "mia": mia["emoji"] if mia else None,
            "comentarios": [{"id": str(c["_id"]), "autor": c["autor_nombre"], "texto": c["texto"],
                             "fecha": c["creado"].isoformat(),
                             "puedo_borrar": c["autor"] == yo() or s["autor"] == yo()} for c in coms]}


@app.get("/api/historias/<sid>/interacciones")
@login_required
def ver_interacciones(sid):
    return jsonify(interacciones_historia(historia_visible(sid)))


@app.post("/api/historias/<sid>/reaccion")
@login_required
def reaccionar_historia(sid):
    """Una reaccion por persona: repetir el mismo emoji la quita; otro emoji la reemplaza."""
    s = historia_visible(sid)
    if s["autor"] == yo():
        raise ErrorApi("No puedes reaccionar a tu propia historia", 403)
    emoji = str(datos().get("emoji", ""))
    if emoji not in REACCIONES:
        raise ErrorApi("Reaccion no permitida")
    clave = {"historia_id": s["_id"], "user": yo()}
    actual = db.story_reactions.find_one(clave)
    if actual and actual["emoji"] == emoji:
        db.story_reactions.delete_one(clave)
    else:
        try:
            db.story_reactions.update_one(
                clave, {"$set": {"emoji": emoji, "creado": datetime.now(timezone.utc), "expira": s["expira"]}},
                upsert=True)
        except DuplicateKeyError:
            pass
    return jsonify(interacciones_historia(s))


@app.post("/api/historias/<sid>/comentarios")
@login_required
def comentar_historia(sid):
    s = historia_visible(sid)
    if s["autor"] == yo():
        raise ErrorApi("No puedes comentar tu propia historia", 403)
    texto = str(datos().get("texto", "")).strip()
    if not 1 <= len(texto) <= 200:
        raise ErrorApi("El comentario debe tener entre 1 y 200 caracteres")
    u = db.users.find_one({"_id": yo()}, {"nombres": 1})
    db.story_comments.insert_one({"historia_id": s["_id"], "autor": u["_id"], "autor_nombre": u["nombres"],
                                  "texto": texto, "creado": datetime.now(timezone.utc), "expira": s["expira"]})
    return jsonify(interacciones_historia(s)), 201


@app.delete("/api/historias/<sid>/comentarios/<cid>")
@login_required
def borrar_comentario_historia(sid, cid):
    """Lo borra su autor o el dueño de la historia."""
    s = historia_visible(sid)
    c = db.story_comments.find_one({"_id": oid(cid), "historia_id": s["_id"]})
    if not c:
        raise ErrorApi("Comentario no encontrado", 404)
    if c["autor"] != yo() and s["autor"] != yo():
        raise ErrorApi("No puedes eliminar este comentario", 403)
    db.story_comments.delete_one({"_id": c["_id"]})
    return jsonify(interacciones_historia(s))


# ---------- grupos (un grupo es el CONJUNTO de sus miembros) ----------
def es_admin_grupo(g, me_id):
    """El creador y los miembros con rol 'admin' pueden editar el grupo."""
    if g["creador"] == me_id:
        return True
    return db.group_members.find_one({"grupo_id": g["_id"], "user": me_id, "rol": "admin"}, {"_id": 1}) is not None


def resumenes_grupos(gs, me_id):
    """Resumen de VARIOS grupos con solo 2 consultas (antes eran 3 por cada grupo)."""
    ids = [g["_id"] for g in gs]
    cuenta = {d["_id"]: d["n"] for d in db.group_members.aggregate([
        {"$match": {"grupo_id": {"$in": ids}}}, {"$group": {"_id": "$grupo_id", "n": {"$sum": 1}}}])}
    mios = {m["grupo_id"]: m.get("rol") for m in db.group_members.find(
        {"grupo_id": {"$in": ids}, "user": me_id}, {"grupo_id": 1, "rol": 1})}
    return [{"id": str(g["_id"]), "nombre": g["nombre"], "descripcion": g.get("descripcion", ""),
             "foto": str(g["foto_id"]) if g.get("foto_id") else None,
             "puedo_editar": g["creador"] == me_id or mios.get(g["_id"]) == "admin",
             "miembros": cuenta.get(g["_id"], 0), "soy_miembro": g["_id"] in mios,
             "soy_creador": g["creador"] == me_id} for g in gs]


def resumen_grupo(g, me_id):
    return resumenes_grupos([g], me_id)[0]


@app.get("/api/grupos")
@login_required
def grupos():
    return jsonify(resumenes_grupos(list(db.groups.find().sort("creado", -1).limit(100)), yo()))


@app.post("/api/grupos")
@login_required
def crear_grupo():
    d = datos()
    nombre = " ".join(str(d.get("nombre", "")).split())
    desc = str(d.get("descripcion", "")).strip()[:200]
    if not 3 <= len(nombre) <= 60:
        raise ErrorApi("El nombre debe tener entre 3 y 60 caracteres")
    ahora = datetime.now(timezone.utc)
    try:
        r = db.groups.insert_one({"nombre": nombre, "nombre_norm": nombre.lower(), "descripcion": desc,
                                  "creador": yo(), "creado": ahora})
    except DuplicateKeyError:
        raise ErrorApi("Ya existe un grupo con ese nombre", 409)
    db.group_members.insert_one({"grupo_id": r.inserted_id, "user": yo(), "rol": "admin", "desde": ahora})
    return jsonify(id=str(r.inserted_id)), 201


@app.get("/api/grupos/<gid>")
@login_required
def ver_grupo(gid):
    g = db.groups.find_one({"_id": oid(gid)})
    if not g:
        raise ErrorApi("Grupo no encontrado", 404)
    ids = [m["user"] for m in db.group_members.find({"grupo_id": g["_id"]}).limit(30)]
    nombres = sorted(u["nombres"] for u in db.users.find({"_id": {"$in": ids}}, {"nombres": 1}))
    return jsonify({**resumen_grupo(g, yo()), "nombres_miembros": nombres})


@app.post("/api/grupos/<gid>/unirse")
@login_required
def unirse_grupo(gid):
    g = db.groups.find_one({"_id": oid(gid)})
    if not g:
        raise ErrorApi("Grupo no encontrado", 404)
    clave = {"grupo_id": g["_id"], "user": yo()}
    if db.group_members.find_one(clave):
        if g["creador"] == yo():
            raise ErrorApi("El creador no puede salirse de su grupo")
        db.group_members.delete_one(clave)
        return jsonify(miembro=False)
    try:
        db.group_members.insert_one({**clave, "rol": "miembro", "desde": datetime.now(timezone.utc)})
    except DuplicateKeyError:
        pass
    return jsonify(miembro=True)


@app.put("/api/grupos/<gid>/foto")
@login_required
def foto_grupo(gid):
    """Pone o quita la foto del grupo. Solo el creador o un administrador del grupo."""
    g = db.groups.find_one({"_id": oid(gid)})
    if not g:
        raise ErrorApi("Grupo no encontrado", 404)
    if not es_admin_grupo(g, yo()):
        raise ErrorApi("Solo el creador o un administrador puede cambiar la foto del grupo", 403)
    d = datos()
    actual = g.get("foto_id")
    if d.get("foto_id"):
        nueva = oid(d["foto_id"])
        if not db.images.find_one({"_id": nueva, "owner": yo()}, {"_id": 1}):
            raise ErrorApi("Imagen invalida")
        db.groups.update_one({"_id": g["_id"]}, {"$set": {"foto_id": nueva}})
    else:
        nueva = None
        db.groups.update_one({"_id": g["_id"]}, {"$unset": {"foto_id": ""}})
    if actual and actual != nueva:
        db.images.delete_one({"_id": actual})          # no dejar fotos viejas huerfanas
    return jsonify(resumen_grupo(db.groups.find_one({"_id": g["_id"]}), yo()))


# ---------- SMarket (marketplace entre sanmarquinos) ----------
MARKET_CATEGORIAS = {"libros", "utiles", "tecnologia", "ropa", "hogar", "comida", "servicios", "otros"}
MARKET_USO = {"nuevo", "como_nuevo", "usado"}
MARKET_MAX_FOTOS = 4
MARKET_MAX_ACTIVOS = 30          # articulos disponibles al mismo tiempo por persona
MARKET_POR_PAGINA = 12
MARKET_PRECIO_MAX = 100000


def _precio(v):
    try:
        p = float(str(v).strip().replace(",", "."))
    except (TypeError, ValueError):
        raise ErrorApi("Precio invalido")
    if not math.isfinite(p) or not 0 <= p <= MARKET_PRECIO_MAX:
        raise ErrorApi(f"El precio debe estar entre 0 y {MARKET_PRECIO_MAX}")
    return round(p, 2)


def _num_opcional(v):
    try:
        x = float(str(v).strip().replace(",", "."))
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def _vendedores_que_me_bloquearon(me_id):
    return [ObjectId(k) for k, v in servicios.relaciones_con(me_id).items()
            if v["estado"] == "BLOQUEADA" and v.get("bloqueado_por") != me_id]


def serializar_market(docs):
    """Articulos listos para el frontend (vendedores y guardados con solo 2 consultas)."""
    me_id = yo()
    ids = [m["_id"] for m in docs]
    vend = {u["_id"]: u for u in db.users.find({"_id": {"$in": list({m["vendedor"] for m in docs})}},
                                                {"nombres": 1, "facultad": 1, "foto_id": 1})}
    guardados = {s["item"] for s in db.market_saves.find({"user": me_id, "item": {"$in": ids}}, {"item": 1})}
    out = []
    for m in docs:
        u = vend.get(m["vendedor"], {})
        out.append({"id": str(m["_id"]), "titulo": m["titulo"], "precio": m["precio"],
                    "categoria": m["categoria"], "uso": m["uso"], "descripcion": m.get("descripcion", ""),
                    "lugar": m.get("lugar", ""), "imagenes": [str(i) for i in m.get("imagenes", [])],
                    "fecha": m["creado"].isoformat(), "vendido": bool(m.get("vendido")),
                    "mio": m["vendedor"] == me_id, "guardado": m["_id"] in guardados,
                    "vendedor": {"id": str(m["vendedor"]), "nombres": u.get("nombres", "Usuario"),
                                 "facultad": u.get("facultad"),
                                 "foto": str(u["foto_id"]) if u.get("foto_id") else None}})
    return out


def _market_item(mid):
    """El articulo; si el vendedor te bloqueo, no existe para ti (igual que con los perfiles)."""
    m = db.market_items.find_one({"_id": oid(mid)})
    if not m:
        raise ErrorApi("Articulo no encontrado", 404)
    if m["vendedor"] != yo():
        doc = db.friend_requests.find_one({"par": servicios.clave_par(yo(), m["vendedor"])},
                                          {"estado": 1, "bloqueado_por": 1})
        if doc and doc["estado"] == "BLOQUEADA" and doc.get("bloqueado_por") != yo():
            raise ErrorApi("Articulo no encontrado", 404)
    return m


@app.get("/api/market")
@login_required
def market_listar():
    """?vista=todo|guardados|mios &q= &cat= &min= &max= &orden=recientes|precio_asc|precio_desc &pag=0"""
    me_id = yo()
    a = request.args
    try:
        pag = min(max(int(a.get("pag", 0)), 0), 200)
    except ValueError:
        pag = 0
    filtro = {}
    vista = a.get("vista", "todo")
    if vista == "mios":
        filtro["vendedor"] = me_id                              # mis articulos: disponibles y vendidos
    else:
        filtro["vendedor"] = {"$nin": _vendedores_que_me_bloquearon(me_id)}
        filtro["vendido"] = False
        if vista == "guardados":
            ids = [s["item"] for s in db.market_saves.find({"user": me_id}, {"item": 1}).limit(500)]
            filtro["_id"] = {"$in": ids}
    q = str(a.get("q", "")).strip()[:60]
    if q:
        rx = {"$regex": re.escape(q), "$options": "i"}         # re.escape evita inyectar expresiones regulares
        filtro["$or"] = [{"titulo": rx}, {"descripcion": rx}]
    cat = a.get("cat", "")
    if cat:
        if cat not in MARKET_CATEGORIAS:
            raise ErrorApi("Categoria invalida")
        filtro["categoria"] = cat
    rango = {}
    pmin, pmax = _num_opcional(a.get("min")), _num_opcional(a.get("max"))
    if pmin is not None:
        rango["$gte"] = pmin
    if pmax is not None:
        rango["$lte"] = pmax
    if rango:
        filtro["precio"] = rango
    orden = {"precio_asc": [("precio", 1), ("_id", -1)],
             "precio_desc": [("precio", -1), ("_id", -1)]}.get(a.get("orden"), [("_id", -1)])
    n = MARKET_POR_PAGINA
    docs = list(db.market_items.find(filtro).sort(orden).skip(pag * n).limit(n + 1))
    return jsonify(items=serializar_market(docs[:n]), hay_mas=len(docs) > n)


@app.get("/api/market/<mid>")
@login_required
def market_ver(mid):
    m = _market_item(mid)
    out = serializar_market([m])[0]
    if not out["mio"]:                                   # para saber si se puede escribir al vendedor
        doc = db.friend_requests.find_one({"par": servicios.clave_par(yo(), m["vendedor"])})
        out["vendedor"]["relacion"] = resumen_relacion(yo(), doc)
    return jsonify(out)


@app.post("/api/market")
@login_required
def market_crear():
    d = datos()
    titulo = " ".join(str(d.get("titulo", "")).split())
    if not 3 <= len(titulo) <= 80:
        raise ErrorApi("El titulo debe tener entre 3 y 80 caracteres")
    precio = _precio(d.get("precio"))
    categoria = str(d.get("categoria", ""))
    if categoria not in MARKET_CATEGORIAS:
        raise ErrorApi("Elige una categoria")
    uso = str(d.get("uso", ""))
    if uso not in MARKET_USO:
        raise ErrorApi("Elige el estado del articulo")
    descripcion = str(d.get("descripcion", "")).strip()
    if len(descripcion) > 1000:
        raise ErrorApi("La descripcion no puede pasar de 1000 caracteres")
    lugar = " ".join(str(d.get("lugar", "")).split())[:80]
    fotos = d.get("imagenes")
    if not isinstance(fotos, list) or not 1 <= len(fotos) <= MARKET_MAX_FOTOS:
        raise ErrorApi(f"Agrega entre 1 y {MARKET_MAX_FOTOS} fotos")
    imgs = [oid(x) for x in fotos]
    if len(set(imgs)) != len(imgs):
        raise ErrorApi("Hay fotos repetidas")
    # Deben ser mis imagenes y no caducar (las de historias llevan `expira`)
    if db.images.count_documents({"_id": {"$in": imgs}, "owner": yo(), "expira": {"$exists": False}}) != len(imgs):
        raise ErrorApi("Imagen invalida")
    if db.market_items.count_documents({"vendedor": yo(), "vendido": False}) >= MARKET_MAX_ACTIVOS:
        raise ErrorApi(f"Ya tienes {MARKET_MAX_ACTIVOS} articulos disponibles. Marca alguno como vendido o eliminalo.")
    doc = {"vendedor": yo(), "titulo": titulo, "precio": precio, "categoria": categoria, "uso": uso,
           "descripcion": descripcion, "lugar": lugar, "imagenes": imgs, "vendido": False,
           "creado": datetime.now(timezone.utc)}
    db.market_items.insert_one(doc)                      # agrega doc["_id"]
    return jsonify(serializar_market([doc])[0]), 201


@app.put("/api/market/<mid>/vendido")
@login_required
def market_vendido(mid):
    """Solo el vendedor: marca el articulo como vendido o vuelve a ponerlo disponible."""
    m = db.market_items.find_one({"_id": oid(mid)})
    if not m:
        raise ErrorApi("Articulo no encontrado", 404)
    if m["vendedor"] != yo():
        raise ErrorApi("Solo el vendedor puede cambiar este articulo", 403)
    vendido = datos().get("vendido", True) is True
    if not vendido and db.market_items.count_documents({"vendedor": yo(), "vendido": False}) >= MARKET_MAX_ACTIVOS:
        raise ErrorApi(f"Ya tienes {MARKET_MAX_ACTIVOS} articulos disponibles")
    db.market_items.update_one({"_id": m["_id"]}, {"$set": {"vendido": vendido}})
    m["vendido"] = vendido
    return jsonify(serializar_market([m])[0])


@app.delete("/api/market/<mid>")
@login_required
def market_borrar(mid):
    """Solo el vendedor. Se borran tambien sus fotos y los 'guardados' de otras personas."""
    m = db.market_items.find_one({"_id": oid(mid)})
    if not m:
        raise ErrorApi("Articulo no encontrado", 404)
    if m["vendedor"] != yo():
        raise ErrorApi("Solo el vendedor puede eliminar este articulo", 403)
    db.market_saves.delete_many({"item": m["_id"]})
    if m.get("imagenes"):
        db.images.delete_many({"_id": {"$in": m["imagenes"]}, "owner": yo()})
    db.market_items.delete_one({"_id": m["_id"]})
    return jsonify(ok=True)


@app.post("/api/market/<mid>/guardar")
@login_required
def market_guardar(mid):
    """Alterna 'guardado' (un par usuario-articulo sin repeticiones, como los 'me gusta')."""
    m = _market_item(mid)
    clave = {"user": yo(), "item": m["_id"]}
    if db.market_saves.delete_one(clave).deleted_count:
        guardado = False
    else:
        try:
            db.market_saves.insert_one({**clave, "creado": datetime.now(timezone.utc)})
        except DuplicateKeyError:
            pass
        guardado = True
    return jsonify(guardado=guardado)


# ---------- mensajes directos (solo entre amigos) ----------
MAX_MSG = 1000
MSG_POR_MINUTO = 20


def exigir_amistad(otro_id):
    """Solo pueden chatear dos personas con amistad ACEPTADA (si hay bloqueo, el estado ya no es ACEPTADA)."""
    if otro_id == yo():
        raise ErrorApi("No puedes escribirte a ti mismo")
    doc = db.friend_requests.find_one({"par": servicios.clave_par(yo(), otro_id)}, {"estado": 1})
    if not doc or doc["estado"] != "ACEPTADA":
        raise ErrorApi("Solo puedes chatear con tus amigos", 403)


def contactos_chat(me_id):
    """Personas que aparecen en mi lista de chats: las que tienen mensajes VISIBLES para mi, mas las
    que archive o vacie (esas conservan su conversacion aunque no tenga mensajes). Eliminar una conversacion
    la quita de la lista (la amistad no cambia: para volver a escribir se usa "Nuevo mensaje"). Si la otra
    persona escribe de nuevo, la conversacion reaparece, pero solo con los mensajes nuevos. Un bloqueo o
    eliminar la amistad NO borra el historial."""
    vis = {"borrado_para": {"$ne": me_id}}
    ids = set(db.messages.distinct("emisor", {"receptor": me_id, **vis})) | \
        set(db.messages.distinct("receptor", {"emisor": me_id, **vis}))
    ids |= {p["otro"] for p in db.chat_prefs.find(
        {"user": me_id, "$or": [{"archivado": True}, {"vaciado": True}]}, {"otro": 1})}
    return list(ids)


def estado_chat(me_id, doc):
    """Si ya no pueden escribirse, el historial se conserva en solo lectura."""
    estado = doc["estado"] if doc else None
    if estado == "ACEPTADA":
        return {"puede_escribir": True, "aviso": ""}
    if estado == "BLOQUEADA" and doc.get("bloqueado_por") == me_id:
        return {"puede_escribir": False,
                "aviso": "Bloqueaste a esta persona. Puedes ver el historial, pero no enviar mensajes."}
    if estado == "BLOQUEADA":
        return {"puede_escribir": False, "aviso": "Ya no puedes enviar mensajes a esta persona."}
    return {"puede_escribir": False,
            "aviso": "Ya no son amigos: puedes ver el historial, pero no enviar mensajes."}


def exigir_conversacion(otro_id):
    """Para LEER el chat: amigos, o personas con historial visible (o chat archivado/vaciado) en comun,
    aunque haya bloqueo."""
    if otro_id == yo():
        raise ErrorApi("No puedes escribirte a ti mismo")
    par = servicios.clave_par(yo(), otro_id)
    doc = db.friend_requests.find_one({"par": par}, {"estado": 1})
    if doc and doc["estado"] == "ACEPTADA":
        return
    if db.chat_prefs.find_one({"user": yo(), "otro": otro_id,
                               "$or": [{"archivado": True}, {"vaciado": True}]}, {"_id": 1}):
        return
    if not db.messages.find_one({"par": par, "borrado_para": {"$ne": yo()}}, {"_id": 1}):
        raise ErrorApi("Solo puedes chatear con tus amigos", 403)


def json_mensaje(m):
    eliminado = bool(m.get("eliminado"))
    return {"id": str(m["_id"]), "mio": m["emisor"] == yo(), "texto": "" if eliminado else m["texto"],
            "fecha": m["creado"].isoformat(), "editado": bool(m.get("editado")) and not eliminado,
            "eliminado": eliminado,
            "imagen": str(m["imagen_id"]) if m.get("imagen_id") and not eliminado else None,
            "archivo": ({"id": str(m["archivo_id"]), "nombre": m.get("archivo_nombre", ""),
                         "tam": m.get("archivo_tam", 0)} if m.get("archivo_id") and not eliminado else None)}


def vista_previa(m):
    """Texto corto para la lista de conversaciones."""
    if m.get("eliminado"):
        return "Se eliminó este mensaje"
    if m.get("texto"):
        return m["texto"]
    return "📷 Foto" if m.get("imagen_id") else "📎 " + m.get("archivo_nombre", "Archivo")


def borrar_adjuntos(msgs):
    imgs = [m["imagen_id"] for m in msgs if m.get("imagen_id")]
    arch = [m["archivo_id"] for m in msgs if m.get("archivo_id")]
    if imgs:
        db.images.delete_many({"_id": {"$in": imgs}})
    if arch:
        db.files.delete_many({"_id": {"$in": arch}})


def purgar_mensajes(par, a, b):
    """Si los DOS ocultaron un mensaje ({a,b} ⊆ borrado_para), nadie puede verlo: se borra de verdad."""
    docs = list(db.messages.find({"par": par, "borrado_para": {"$all": [a, b]}}))
    if docs:
        borrar_adjuntos(docs)
        db.messages.delete_many({"_id": {"$in": [m["_id"] for m in docs]}})


@app.get("/api/mensajes")
@login_required
def conversaciones():
    """Una conversacion por persona con mensajes visibles (o archivada/vaciada), con el ultimo mensaje,
    los no leidos y si esta archivada."""
    me_id = yo()
    amigos_ids = contactos_chat(me_id)          # quienes tienen mensajes visibles para mi (o chat archivado/vaciado)
    rels = servicios.relaciones_con(me_id)
    prefs = {p["otro"]: p for p in db.chat_prefs.find({"user": me_id})}
    pares = {servicios.clave_par(me_id, a): a for a in amigos_ids}
    ids_ult = [d["m"] for d in db.messages.aggregate([
        {"$match": {"par": {"$in": list(pares)}, "borrado_para": {"$ne": me_id}}},
        {"$group": {"_id": "$par", "m": {"$max": "$_id"}}}])]
    ultimos = {m["par"]: m for m in db.messages.find({"_id": {"$in": ids_ult}})}    
    sin_leer = {d["_id"]: d["n"] for d in db.messages.aggregate([
        {"$match": {"receptor": me_id, "leido": False,
                    "eliminado": {"$ne": True}, "borrado_para": {"$ne": me_id}}},
        {"$group": {"_id": "$emisor", "n": {"$sum": 1}}}])}
    users = {u["_id"]: u for u in db.users.find({"_id": {"$in": amigos_ids}}, {"nombres": 1, "foto_id": 1})}
    out = []
    for par, a in pares.items():
        u = users.get(a)
        if not u:
            continue
        m = ultimos.get(par)
        out.append({"id": str(a), "nombres": u["nombres"],
                    "foto": str(u["foto_id"]) if u.get("foto_id") else None,
                    "ultimo": (("Tú: " if m["emisor"] == me_id else "") + vista_previa(m))[:60] if m else "",
                    "fecha": m["creado"].isoformat() if m else None,
                    "no_leidos": sin_leer.get(a, 0),
                    "archivado": bool(prefs.get(a, {}).get("archivado")),
                    **estado_chat(me_id, rels.get(str(a)))})
    out.sort(key=lambda c: c["nombres"].lower())
    out.sort(key=lambda c: c["fecha"] or "", reverse=True)       # recientes primero
    return jsonify(out)


@app.get("/api/mensajes-no-leidos")
@login_required
def mensajes_no_leidos():
    return jsonify(total=contar_no_leidos())


def contar_no_leidos():
    """1 sola consulta (contactos_chat ya incluye a todo el que tiene mensajes visibles para mi)."""
    return db.messages.count_documents(
        {"receptor": yo(), "leido": False, "eliminado": {"$ne": True}, "borrado_para": {"$ne": yo()}})


@app.get("/api/mensajes/<otro>")
@login_required
def historial(otro):
    """Sin parametros: los ultimos 50. Con ?despues=<id>: solo los mensajes nuevos (para actualizar el chat)."""
    otro_id = oid(otro)
    exigir_conversacion(otro_id)
    par = servicios.clave_par(yo(), otro_id)
    despues = request.args.get("despues")
    visibles = {"par": par, "borrado_para": {"$ne": yo()}}          # lo que borre "para mi" no se ve
    if despues:
        docs = list(db.messages.find({**visibles, "_id": {"$gt": oid(despues)}}).sort("_id", 1).limit(100))
    else:
        docs = list(db.messages.find(visibles).sort("_id", -1).limit(50))[::-1]
    if any(m["receptor"] == yo() and not m["leido"] for m in docs):
        db.messages.update_many({"par": par, "receptor": yo(), "leido": False}, {"$set": {"leido": True}})
    return jsonify([json_mensaje(m) for m in docs])


@app.post("/api/mensajes/<otro>")
@login_required
def enviar_mensaje(otro):
    otro_id = oid(otro)
    exigir_amistad(otro_id)
    d = datos()
    texto = str(d.get("texto", "")).strip()
    img = None
    if d.get("imagen_id"):
        img = oid(d["imagen_id"])
        if not db.images.find_one({"_id": img, "owner": yo()}, {"_id": 1}):
            raise ErrorApi("Imagen invalida")
        if d.get("archivo_id"):
            raise ErrorApi("Envía una foto o un archivo por mensaje")
    if len(texto) > MAX_MSG or (not texto and not img and not d.get("archivo_id")):
        raise ErrorApi(f"Escribe un mensaje (máx. {MAX_MSG} caracteres) o adjunta una foto o un archivo")
    ahora = datetime.now(timezone.utc)
    recientes = db.messages.count_documents(
        {"emisor": yo(), "creado": {"$gt": ahora - timedelta(seconds=60)}})
    if recientes >= MSG_POR_MINUTO:
        raise ErrorApi("Estás enviando mensajes muy rápido. Espera un momento.", 429)
    doc = {"par": servicios.clave_par(yo(), otro_id), "emisor": yo(), "receptor": otro_id,
           "texto": texto, "creado": ahora, "leido": False}
    if img:
        doc["imagen_id"] = img
    if d.get("archivo_id"):
        a = tomar_archivo(d["archivo_id"])
        doc.update(archivo_id=a["_id"], archivo_nombre=a["nombre"], archivo_tam=a["tam"])
    db.messages.insert_one(doc)
    # Un mensaje nuevo saca el chat del archivo (para quien lo habia archivado, sea quien escribe o quien recibe)
    db.chat_prefs.update_many(
        {"archivado": True, "$or": [{"user": otro_id, "otro": yo()}, {"user": yo(), "otro": otro_id}]},
        {"$set": {"archivado": False}})
    return jsonify(ok=True), 201


@app.get("/api/mensajes/<otro>/cambios")
@login_required
def cambios_mensajes(otro):
    """Mensajes editados o eliminados desde `desde` (asi el otro usuario ve los cambios en vivo).
    Sin `desde` solo devuelve la hora del servidor, que sirve como punto de partida."""
    otro_id = oid(otro)
    exigir_conversacion(otro_id)
    ahora = datetime.now(timezone.utc)                # se toma ANTES de consultar para no perder cambios
    desde = request.args.get("desde")
    if not desde:
        return jsonify(ahora=ahora.isoformat(), cambios=[])
    try:
        t = datetime.fromisoformat(desde)
    except ValueError:
        raise ErrorApi("Fecha invalida")
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    docs = db.messages.find({"par": servicios.clave_par(yo(), otro_id), "modificado": {"$gt": t},
                             "borrado_para": {"$ne": yo()}}).limit(100)
    return jsonify(ahora=ahora.isoformat(), cambios=[json_mensaje(m) for m in docs])


def mensaje_del_chat(otro_id, mid):
    exigir_conversacion(otro_id)
    m = db.messages.find_one({"_id": oid(mid), "par": servicios.clave_par(yo(), otro_id)})
    if not m or yo() in m.get("borrado_para", []):
        raise ErrorApi("Mensaje no encontrado", 404)
    return m


@app.put("/api/mensajes/<otro>/<mid>")
@login_required
def editar_mensaje(otro, mid):
    m = mensaje_del_chat(oid(otro), mid)
    exigir_amistad(oid(otro))                       # no se editan mensajes si ya no son amigos / hay bloqueo
    if m["emisor"] != yo():
        raise ErrorApi("Solo puedes editar tus propios mensajes", 403)
    if m.get("eliminado"):
        raise ErrorApi("No se puede editar un mensaje eliminado", 409)
    texto = str(datos().get("texto", "")).strip()
    minimo = 0 if (m.get("imagen_id") or m.get("archivo_id")) else 1      # con adjunto, el texto es opcional
    if not minimo <= len(texto) <= MAX_MSG:
        raise ErrorApi(f"El mensaje debe tener entre {minimo} y {MAX_MSG} caracteres")
    db.messages.update_one({"_id": m["_id"]},
                           {"$set": {"texto": texto, "editado": True, "modificado": datetime.now(timezone.utc)}})
    return jsonify(json_mensaje(db.messages.find_one({"_id": m["_id"]})))


@app.delete("/api/mensajes/<otro>/<mid>")
@login_required
def borrar_mensaje(otro, mid):
    """?para=mi  -> solo desaparece para mi.  ?para=todos -> solo el emisor; queda 'Se eliminó este mensaje'."""
    otro_id = oid(otro)
    m = mensaje_del_chat(otro_id, mid)
    para = request.args.get("para", "mi")
    if para == "todos":
        exigir_amistad(otro_id)
        if m["emisor"] != yo():
            raise ErrorApi("Solo puedes eliminar para todos tus propios mensajes", 403)
        borrar_adjuntos([m])
        db.messages.update_one({"_id": m["_id"]}, {
            "$set": {"eliminado": True, "texto": "", "modificado": datetime.now(timezone.utc)},
            "$unset": {"imagen_id": "", "archivo_id": "", "archivo_nombre": "", "archivo_tam": ""}})
    elif para == "mi":
        db.messages.update_one({"_id": m["_id"]}, {"$addToSet": {"borrado_para": yo()}})
        purgar_mensajes(m["par"], yo(), otro_id)
    else:
        raise ErrorApi("Opcion invalida")
    return jsonify(ok=True)


@app.delete("/api/mensajes/<otro>")
@login_required
def borrar_conversacion(otro):
    """ELIMINAR CHAT (solo para mi): desaparece de mi lista y se borran mis mensajes. La otra persona conserva
    los suyos; si ambos los eliminan, se purgan de verdad. Sigo pudiendo escribirle desde "Nuevo mensaje"
    si somos amigos."""
    otro_id = oid(otro)
    if otro_id == yo():
        raise ErrorApi("No puedes escribirte a ti mismo")
    par = servicios.clave_par(yo(), otro_id)
    db.messages.update_many({"par": par}, {"$addToSet": {"borrado_para": yo()}})
    purgar_mensajes(par, yo(), otro_id)
    db.chat_prefs.delete_one({"user": yo(), "otro": otro_id})     # ya no queda archivado ni "vaciado"
    return jsonify(ok=True)


def _otro_chat(otro):
    otro_id = oid(otro)
    if otro_id == yo():
        raise ErrorApi("No puedes escribirte a ti mismo")
    if not db.users.find_one({"_id": otro_id}, {"_id": 1}):
        raise ErrorApi("Usuario no encontrado", 404)
    return otro_id


@app.post("/api/chats/<otro>/archivar")
@login_required
def archivar_chat(otro):
    """ARCHIVAR CHAT (solo para mi): {"archivado": true|false}. El chat sale de la lista principal y se ve en
    "Archivados". Si llega un mensaje nuevo, vuelve solo a la lista principal."""
    otro_id = _otro_chat(otro)
    valor = datos().get("archivado", True) is True
    clave = {"user": yo(), "otro": otro_id}
    if valor:
        db.chat_prefs.update_one(clave, {"$set": {"archivado": True}}, upsert=True)
    else:
        db.chat_prefs.update_one(clave, {"$set": {"archivado": False}})
        db.chat_prefs.delete_one({**clave, "vaciado": {"$ne": True}})   # sin nada que recordar: se borra el registro
    return jsonify(archivado=valor)


@app.post("/api/chats/<otro>/vaciar")
@login_required
def vaciar_chat(otro):
    """VACIAR CHAT (solo para mi): borra todos mis mensajes pero la conversacion se queda en mi lista.
    La otra persona conserva los suyos; si ambos los ocultan, se purgan de verdad."""
    otro_id = _otro_chat(otro)
    par = servicios.clave_par(yo(), otro_id)
    db.messages.update_many({"par": par}, {"$addToSet": {"borrado_para": yo()}})
    purgar_mensajes(par, yo(), otro_id)
    db.chat_prefs.update_one({"user": yo(), "otro": otro_id}, {"$set": {"vaciado": True}}, upsert=True)
    return jsonify(ok=True)


# ---------- reportes de cuentas ----------
@app.post("/api/reportar/<otro>")
@login_required
def reportar(otro):
    """Una cuenta solo puede reportar a otra una vez. Con REPORTES_LIMITE cuentas distintas,
    la cuenta reportada se suspende DIAS_SUSPENSION dias y su contador se reinicia."""
    otro_id = oid(otro)
    if otro_id == yo():
        raise ErrorApi("No puedes reportarte a ti mismo")
    if not db.users.find_one({"_id": otro_id}, {"_id": 1}):
        raise ErrorApi("Usuario no encontrado", 404)
    d = datos()
    motivo = str(d.get("motivo", ""))
    if motivo not in MOTIVOS_REPORTE:
        raise ErrorApi("Motivo invalido")
    detalle = str(d.get("detalle", "")).strip()[:200]
    ahora = datetime.now(timezone.utc)
    if db.reports.find_one({"reportado": otro_id, "reportante": yo()}, {"_id": 1}):
        raise ErrorApi("Ya reportaste a esta cuenta", 409)
    try:
        db.reports.insert_one({"reportado": otro_id, "reportante": yo(), "motivo": motivo,
                               "detalle": detalle, "creado": ahora, "activo": True})
    except DuplicateKeyError:
        raise ErrorApi("Ya reportaste a esta cuenta", 409)
    if db.reports.count_documents({"reportado": otro_id, "activo": True}) >= REPORTES_LIMITE:
        db.users.update_one({"_id": otro_id},
                            {"$set": {"suspendido_hasta": ahora + timedelta(days=DIAS_SUSPENSION)}})
        db.reports.update_many({"reportado": otro_id, "activo": True}, {"$set": {"activo": False}})
        _CACHE_USR.pop(str(otro_id), None)       # la suspension se aplica al instante
    return jsonify(ok=True), 201


@app.get("/api/mis-reportes")
@login_required
def mis_reportes():
    """Solo devuelve el conteo de MI cuenta: nadie mas puede verlo y nunca se revela quien reporto."""
    n = db.reports.count_documents({"reportado": yo(), "activo": True})
    return jsonify(reportes=n, limite=REPORTES_LIMITE, dias=DIAS_SUSPENSION)


@app.delete("/api/reportar/<otro>")
@login_required
def cancelar_reporte(otro):
    """Retira mi reporte mientras siga activo (si ya provoco una suspension, ya no se puede retirar)."""
    r = db.reports.delete_one({"reportado": oid(otro), "reportante": yo(), "activo": True})
    if not r.deleted_count:
        raise ErrorApi("No tienes un reporte activo contra esta cuenta", 404)
    return jsonify(ok=True)


# ---------- notificaciones (globos del menu) ----------
@app.get("/api/notificaciones")
@login_required
def notificaciones():
    """Mensajes sin leer + solicitudes de amistad recibidas pendientes."""
    solicitudes = db.friend_requests.count_documents({"receptor": yo(), "estado": "PENDIENTE"})
    return jsonify(mensajes=contar_no_leidos(), solicitudes=solicitudes)


# ---------- buscador rapido (personas y grupos) ----------
@app.get("/api/buscar-rapido")
@login_required
def buscar_rapido():
    q = str(request.args.get("q", "")).strip()[:60]
    if len(q) < 2:
        return jsonify(personas=[], grupos=[])
    rx = {"$regex": re.escape(q), "$options": "i"}      # re.escape evita inyectar expresiones regulares
    yo_id = yo()
    rels = servicios.relaciones_con(yo_id)
    bloqueadores = [ObjectId(k) for k, v in rels.items()
                    if v["estado"] == "BLOQUEADA" and v.get("bloqueado_por") != yo_id]
    filtro = {"$and": [{"$or": [{"nombres": rx}, {"escuela": rx}, {"facultad": rx}]},
                       {"_id": {"$ne": yo_id}}, {"_id": {"$nin": bloqueadores}}]}
    reps = reportes_mios()
    personas = [publico(u, resumen_relacion(yo_id, rels.get(str(u["_id"])), u["_id"], reps))
                for u in db.users.find(filtro, PROY).limit(20)]
    return jsonify(personas=personas,
                   grupos=resumenes_grupos(list(db.groups.find({"nombre": rx}).limit(10)), yo_id))


if __name__ == "__main__":
    app.run(debug=os.getenv("APP_ENV") != "production")