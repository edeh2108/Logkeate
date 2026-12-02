from bson import ObjectId
from db import db

n = 0
for d in db.friend_requests.find({"emisor": None, "bloqueado_por": {"$ne": None}}):
    a, b = (ObjectId(x) for x in d["par"].split("|"))
    otro = b if d["bloqueado_por"] == a else a
    db.friend_requests.update_one({"_id": d["_id"]},
        {"$set": {"emisor": d["bloqueado_por"], "receptor": otro}})
    n += 1
print("Reparadas:", n)