// Creates an API key and prints it once; only its SHA-256 hash is stored.
//   node tools/create-key.ts <name> [requests a minute] [tokens a day]
import { createClient } from "redis";
import { createKey } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";

const [name = "default", rpm = "60", dailyTokens = "100000"] = process.argv.slice(2);
const redis = createClient({ url: loadConfig().redisUrl });
await redis.connect();
const { raw, key } = await createKey(redis, { name, rpm: Number(rpm), dailyTokens: Number(dailyTokens) });
await redis.close();
console.log(`${key.id} (${name}): ${rpm} requests a minute, ${dailyTokens} tokens a day`);
console.log(`key: ${raw}`);
console.log("Store it now: it can't be shown again.");
