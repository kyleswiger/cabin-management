// Minimal in-memory stand-in for the DocumentClient, enough for the code under test.
// Supports Get/Put/Delete/Update by key, GSI1 queries, conditional writes and transactions
// with the handful of condition expressions this codebase uses.
import { ddb } from "../src/lib/db.js";
import { TransactionCanceledException, ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, DeleteCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";

// Bundling renames classes, so identify commands by identity, not constructor.name.
const COMMANDS = new Map<unknown, string>([
  [GetCommand, "GetCommand"],
  [PutCommand, "PutCommand"],
  [DeleteCommand, "DeleteCommand"],
  [QueryCommand, "QueryCommand"],
  [TransactWriteCommand, "TransactWriteCommand"],
]);

type Item = Record<string, unknown>;
export const items = new Map<string, Item>();
const key = (k: Item) => `${k.PK}|${k.SK}`;

export function reset(): void {
  items.clear();
}

/** Evaluate the subset of condition expressions used by the code under test. */
function check(cond: string | undefined, current: Item | undefined, names: Record<string, string> = {}, values: Item = {}): boolean {
  if (!cond) return true;
  return cond.split(/\s+OR\s+/).some((clause) => {
    clause = clause.trim().replace(/^\(|\)$/g, "");
    let m = clause.match(/^attribute_not_exists\((\S+)\)$/);
    if (m) return current === undefined || current[names[m[1]] ?? m[1]] === undefined;
    m = clause.match(/^attribute_exists\((\S+)\)$/);
    if (m) return current !== undefined && current[names[m[1]] ?? m[1]] !== undefined;
    m = clause.match(/^(\S+)\s*=\s*(:\S+)$/);
    if (m) return current !== undefined && current[names[m[1]] ?? m[1]] === values[m[2]];
    throw new Error(`fake-ddb: unsupported condition ${clause}`);
  });
}

interface Op {
  Put?: { Item: Item; ConditionExpression?: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Item };
  Delete?: { Key: Item; ConditionExpression?: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Item };
}

function opKey(op: Op): string {
  return op.Put ? key(op.Put.Item) : key(op.Delete!.Key);
}

function opOk(op: Op): boolean {
  const o = (op.Put ?? op.Delete)!;
  return check(o.ConditionExpression, items.get(opKey(op)), o.ExpressionAttributeNames, o.ExpressionAttributeValues);
}

function apply(op: Op): void {
  if (op.Put) items.set(key(op.Put.Item), structuredClone(op.Put.Item));
  else items.delete(key(op.Delete!.Key));
}

/** Hook run before each transaction commits; lets a test interleave a competing writer. */
export const hooks: { beforeTransact?: () => void } = {};
export const calls: string[] = [];

export function install(): void {
  (ddb as unknown as { send: (cmd: unknown) => Promise<unknown> }).send = async (cmd: unknown) => {
    const name = COMMANDS.get((cmd as object).constructor) ?? (cmd as object).constructor.name;
    const input = (cmd as { input: Item }).input as Record<string, any>;
    calls.push(name);
    switch (name) {
      case "GetCommand": {
        const it = items.get(key(input.Key));
        return { Item: it ? structuredClone(it) : undefined };
      }
      case "PutCommand":
      case "DeleteCommand": {
        const op: Op = name === "PutCommand" ? { Put: input as Op["Put"] } : { Delete: input as Op["Delete"] };
        if (!opOk(op)) throw new ConditionalCheckFailedException({ message: "The conditional request failed", $metadata: {} });
        apply(op);
        return {};
      }
      case "QueryCommand": {
        const pk = input.ExpressionAttributeValues[":pk"];
        return { Items: [...items.values()].filter((i) => i.GSI1PK === pk).map((i) => structuredClone(i)) };
      }
      case "TransactWriteCommand": {
        hooks.beforeTransact?.();
        hooks.beforeTransact = undefined;
        const ops = input.TransactItems as Op[];
        const reasons = ops.map((op) => ({ Code: opOk(op) ? "None" : "ConditionalCheckFailed" }));
        if (reasons.some((r) => r.Code !== "None")) {
          throw new TransactionCanceledException({ message: "Transaction cancelled", $metadata: {}, CancellationReasons: reasons });
        }
        ops.forEach(apply);
        return {};
      }
      default:
        throw new Error(`fake-ddb: unsupported command ${name}`);
    }
  };
}
