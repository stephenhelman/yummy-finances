// A database client that can only see and touch ONE tenant. Every query gets that tenant's businessId; whatever can't be
// limited that way is refused. This is a second wall: callers keep passing businessId themselves.
//
// What it cannot do: it limits the rows a query is ABOUT, not what those rows point at. A row of this tenant holding
// another tenant's categoryId (or account, rule, group...) is stopped by the database: those foreign keys include
// businessId (see prisma/schema.prisma).
//
// Not here: User and Membership (user-db.ts), PlaidItem (user-db.ts by owner, tenant-banks.ts by tenant), Business
// (tenant-settings.ts), and sign-in tokens. Its type offers only the tenant models, so reaching for another does not compile.
import type { MembershipRole, PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";

/** Every tenant model, with its relation fields (writing through those is refused). A test keeps both equal to the schema. */
export const SCOPED_MODELS: Readonly<Record<string, readonly string[]>> = {
  AuditLog: ["business"],
  BankAccount: ["business", "plaidItem", "ownerUser", "transactions", "tenantTransactions", "statementDocuments", "tenantStatementDocuments"],
  BankTransaction: ["business", "account", "tenantAccount", "statementLine", "tenantStatementLine", "category", "rule", "settlement", "supersededBy", "supersedes"],
  Category: ["business", "group", "rules", "transactions"],
  CategoryGroup: ["business", "categories"],
  CloverOrder: ["business"],
  CloverPayment: ["business", "refunds"],
  CloverRefund: ["business", "payment"],
  CloverTender: ["business"],
  Connector: ["business"],
  JobRun: ["business"],
  MonthSnapshot: ["business"],
  Rule: ["business", "category", "transactions"],
  Settlement: ["business", "bankTransaction"],
  StatementDocument: ["business", "account", "tenantAccount", "uploadedBy", "lines", "tenantLines"],
  StatementLine: ["business", "document", "tenantDocument", "transaction", "tenantTransaction"],
};

export type TenantDb = Pick<
  PrismaClient,
  "auditLog" | "bankAccount" | "bankTransaction" | "category" | "categoryGroup" | "cloverOrder" | "cloverPayment" | "cloverRefund" | "cloverTender" | "connector" | "jobRun" | "monthSnapshot" | "rule" | "settlement" | "statementDocument" | "statementLine" | "$transaction"
>;

/** Models that have a businessId and are deliberately NOT here, and why. */
export const UNSCOPED_WITH_BUSINESS_ID: Readonly<Record<string, string>> = {
  PlaidItem: "a bank login belongs to a person: user-db.ts by ownerUserId, tenant-banks.ts by tenant",
  Membership: "says who may open a tenant: user-db.ts, by userId",
  LoginToken: "signing in is not about a tenant",
};

const READS = new Set(["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany", "count", "aggregate", "groupBy"]);
const WRITES = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany"]);

export class TenantViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantViolation";
  }
}

export type TenantContext = { businessId: string; role: MembershipRole };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function tenantDb(ctx: TenantContext, client: PrismaClient = db): TenantDb {
  const { businessId, role } = ctx;
  // an empty id would drop the filter altogether: Prisma ignores `undefined`
  if (typeof businessId !== "string" || !businessId) throw new TenantViolation("tenantDb needs a businessId");
  const readOnly = role !== "OWNER" && role !== "ADMIN";

  const conflict = (where: string) => new TenantViolation(`${where} names another tenant`);
  const isMine = (v: unknown) => v === undefined || v === businessId || (isObj(v) && Object.keys(v).length === 1 && v.equals === businessId);

  /** Looks through AND / OR / NOT and compound unique keys (businessId_key and the like). */
  function checkWhere(where: unknown, at: string): void {
    if (Array.isArray(where)) return where.forEach((w) => checkWhere(w, at));
    if (!isObj(where)) return;
    for (const [key, value] of Object.entries(where)) {
      if (key === "businessId") {
        if (!isMine(value)) throw conflict(at);
      } else if (key === "AND" || key === "OR" || key === "NOT" || key.split("_").includes("businessId")) checkWhere(value, at);
    }
  }

  const scoped = (where: unknown, at: string): Obj => {
    checkWhere(where, at);
    return { ...(isObj(where) ? where : {}), businessId };
  };

  function data(model: string, row: unknown, at: string, stamp: boolean): Obj {
    if (!isObj(row)) throw new TenantViolation(`${at} has no data`);
    const nested = SCOPED_MODELS[model].find((field) => row[field] !== undefined);
    if (nested) throw new TenantViolation(`${at} writes through the "${nested}" relation: set the id column instead`);
    if (row.businessId !== undefined && row.businessId !== businessId) throw conflict(at);
    return stamp ? { ...row, businessId } : row;
  }

  const scopedClient = client.$extends({
    name: "tenant",
    query: {
      // top level, not $allModels: raw SQL passes through here too (with no model) and is refused
      async $allOperations({ model, operation, args, query }) {
        const at = `${model ?? "raw SQL"}.${operation}`;
        if (!model || !Object.hasOwn(SCOPED_MODELS, model)) throw new TenantViolation(`${at} is not available on a tenant client`);
        const write = WRITES.has(operation);
        if (!write && !READS.has(operation)) throw new TenantViolation(`${at} is not a known operation`);
        if (write && readOnly) throw new TenantViolation(`${at}: this access is read-only`);

        const next: Obj = { ...(args as Obj | undefined) };
        if (operation === "create") next.data = data(model, next.data, at, true);
        else if (operation === "createMany" || operation === "createManyAndReturn") next.data = [next.data].flat().map((row) => data(model, row, at, true));
        else {
          next.where = scoped(next.where, at);
          if (operation === "upsert") {
            next.create = data(model, next.create, at, true);
            next.update = data(model, next.update, at, false);
          } else if (operation.startsWith("update")) next.data = data(model, next.data, at, false);
        }
        return query(next as typeof args);
      },
    },
  });
  return scopedClient as unknown as TenantDb;
}
