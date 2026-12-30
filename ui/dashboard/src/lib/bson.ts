// bsonToPlain repairs the shape a BSON document takes when it round-trips
// through an `interface{}`-typed field on the server.
//
// The Go driver decodes an embedded document inside such a field as a
// primitive.D — an ORDERED slice of {Key, Value} pairs — which JSON-encodes as
// an array of two-key objects rather than as an object. Anything the server
// stores in a generic map and hands back (a tool event's output, a proposal's
// payload) arrives in that shape once it has been persisted and re-read.
//
// Walks arrays and objects, converting every D-shaped array it finds and
// leaving everything else alone.
export function bsonToPlain(v: unknown): unknown {
  if (Array.isArray(v)) {
    const isD = v.length > 0 && v.every(
      e => e !== null && typeof e === 'object' && !Array.isArray(e)
        && Object.keys(e as object).length === 2 && 'Key' in (e as object) && 'Value' in (e as object),
    );
    if (isD) {
      const obj: Record<string, unknown> = {};
      for (const e of v as { Key: string; Value: unknown }[]) obj[e.Key] = bsonToPlain(e.Value);
      return obj;
    }
    return v.map(bsonToPlain);
  }
  if (v !== null && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) o[k] = bsonToPlain(val);
    return o;
  }
  return v;
}
