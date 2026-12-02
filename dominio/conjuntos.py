def interseccion(a, b) -> set:
    return set(a) & set(b)


def union(*conjuntos) -> set:
    return set().union(*map(set, conjuntos))


def diferencia(a, b) -> set:
    return set(a) - set(b)


def jaccard(a, b) -> float:
    """|A ∩ B| / |A ∪ B|  (0.0 si ambos vacios)."""
    a, b = set(a), set(b)
    u = a | b
    return len(a & b) / len(u) if u else 0.0
