// Connects a SANDBOX bank the way the app does (a person's login, through connectItem) and assigns its accounts to a tenant the
// way /banks does (moveAccount). The person is one of the tenant's owners: bank logins belong to people.
import type { PrismaClient } from "../../src/generated/prisma/client";
import { PLAID_DAYS_REQUESTED } from "../../src/lib/plaid-config";
import { connectItem, getPlaid } from "../../src/lib/plaid";
import { moveAccount } from "../../src/lib/system/move-account";
import { userBanks } from "../../src/lib/system/user-banks";

export async function ownerOf(client: PrismaClient, businessId: string) {
  const m = await client.membership.findFirst({ where: { businessId, role: "OWNER" }, orderBy: { createdAt: "asc" }, include: { user: true } });
  if (!m) throw new Error("This tenant has no owner to connect a bank as");
  return m.user;
}

export async function connectSandboxBank(client: PrismaClient, businessId: string | null, opts: { institution?: string; username?: string; as?: string } = {}) {
  const { client: plaid, env } = getPlaid();
  if (env !== "sandbox") throw new Error("sandbox only");
  const user = opts.as ? await client.user.findUniqueOrThrow({ where: { id: opts.as } }) : await ownerOf(client, businessId!);
  const pt = await plaid.sandboxPublicTokenCreate({
    institution_id: opts.institution ?? "ins_109508",
    initial_products: ["transactions" as never],
    options: { override_username: opts.username ?? "user_good", override_password: "pass_good", transactions: { days_requested: PLAID_DAYS_REQUESTED } },
  });
  const item = await connectItem(userBanks(user.id, client), { publicToken: pt.data.public_token });
  if (businessId) {
    for (const a of await client.bankAccount.findMany({ where: { plaidItemId: item.id } })) {
      const r = await moveAccount({ userId: user.id, actor: "script", accountId: a.id, toBusinessId: businessId, expectManual: 0 }, client);
      if (!r.ok) throw new Error(`could not assign ${a.name}: ${r.reason}`);
    }
  }
  return { item, user };
}
