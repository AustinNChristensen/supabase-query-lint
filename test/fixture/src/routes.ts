import { ALSO_NOT_DELETED, NOT_DELETED, OWN } from "@/lib/filters";

export async function list(db: any, term: string, ids: string[], orgId: number) {
  const { data } = await db.from("invoices").select("id").eq("org_id", orgId);
  for (const id of ids) {
    await db.from("invoices").update({ seen: true }).eq("id", id).eq("org_id", orgId);
  }
  const { data: found, error } = await db.from("customers").select("id").or(`name.ilike.%${term}%`).limit(20);
  const { data: safe, error: e2 } = await db.from("customers").select("id").eq("org_id", orgId).or(NOT_DELETED).or(OWN).or(ALSO_NOT_DELETED).limit(5);
  const { data: any, error: e3 } = await db.from("customers").select("id").eq("id", ids[0]);
  return { data, found, safe, any, error, e2, e3 };
}
