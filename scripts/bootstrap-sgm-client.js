import "dotenv/config";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createServiceClientBootstrapService } from "../src/modules/security/service-client-bootstrap.service.js";

function sanitizeErrorText(value) {
  return String(value)
    .replace(/postgres(?:ql)?:\/\/[^\s"'`<>]+/gi, "[URL PostgreSQL removida]")
    .replace(
      /(password|passwd|pwd|secret|token)\s*[=:]\s*[^,\s;]+/gi,
      "$1=[removido]",
    );
}

function parseScopesCsv(raw) {
  if (raw === undefined) {
    return undefined;
  }

  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseExternalStoreSpec(spec) {
  const separatorIndex = spec.indexOf(":");
  if (separatorIndex === -1) {
    return { externalId: spec.trim() };
  }

  const externalId = spec.slice(0, separatorIndex).trim();
  const name = spec.slice(separatorIndex + 1).trim();

  return name ? { externalId, name } : { externalId };
}

export function parseBootstrapCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      "client-id": { type: "string" },
      name: { type: "string" },
      scopes: { type: "string" },
      "store-scopes": { type: "string" },
      "store-id": { type: "string", multiple: true },
      "store-external": { type: "string", multiple: true },
      "issue-credential": { type: "boolean" },
      "no-issue-credential": { type: "boolean" },
      "actor-id": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    return { help: true };
  }

  if (values["issue-credential"] && values["no-issue-credential"]) {
    throw new Error("Use apenas --issue-credential ou --no-issue-credential.");
  }

  const issueCredential = values["issue-credential"]
    ? true
    : values["no-issue-credential"]
      ? false
      : undefined;

  return {
    help: false,
    json: values.json,
    input: {
      clientId: values["client-id"],
      name: values.name,
      ...(values.scopes !== undefined
        ? { scopes: parseScopesCsv(values.scopes) }
        : {}),
      ...(values["store-scopes"] !== undefined
        ? { storeScopes: parseScopesCsv(values["store-scopes"]) }
        : {}),
      ...(values["store-id"] ? { storeIds: values["store-id"] } : {}),
      ...(values["store-external"]
        ? {
            externalStores: values["store-external"].map(
              parseExternalStoreSpec,
            ),
          }
        : {}),
      ...(issueCredential !== undefined ? { issueCredential } : {}),
      ...(values["actor-id"] ? { actorId: values["actor-id"] } : {}),
    },
  };
}

function printUsage() {
  console.log(`Uso:
  node scripts/bootstrap-sgm-client.js --client-id <id> --name <nome> [opções]

Opções:
  --client-id <id>                Identificador único do ServiceClient (ex.: sgm-backend)
  --name <nome>                   Nome descritivo do cliente
  --scopes <lista>                Scopes globais separados por vírgula (padrão: todos os scopes SGM)
  --store-scopes <lista>          Scopes concedidos por loja (padrão: mesmos de --scopes)
  --store-id <uuid>               UUID de Store já existente para conceder grant (repetível)
  --store-external <ext[:nome]>   externalId (Loja.id do SGM); informe ":Nome" para criar se não existir (repetível)
  --issue-credential              Força emissão de nova ServiceCredential mesmo se o cliente já existir
  --no-issue-credential           Não emite credencial ao criar/atualizar
  --actor-id <id>                 Identificador do operador registrado na auditoria (padrão: bootstrap-cli)
  --json                          Imprime saída em JSON
  -h, --help                      Exibe esta ajuda`);
}

async function main() {
  const parsed = parseBootstrapCliArgs(process.argv.slice(2));

  if (parsed.help) {
    printUsage();
    return;
  }

  let prisma;
  try {
    ({ prisma } = await import("../src/db/prisma.js"));
    const bootstrapService = createServiceClientBootstrapService(prisma);
    const result = await bootstrapService.bootstrap(parsed.input);

    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(
      result.created
        ? `ServiceClient "${result.serviceClient.clientId}" criado (${result.serviceClient.id}).`
        : `ServiceClient "${result.serviceClient.clientId}" atualizado (${result.serviceClient.id}).`,
    );
    console.log(`Scopes globais: ${result.serviceClient.scopes.join(", ")}`);
    console.log(`Lojas com grant: ${result.stores.length}`);
    for (const store of result.stores) {
      console.log(
        `  - ${store.name} (id=${store.id}, externalId=${store.externalId ?? "null"}): ${store.scopes.join(", ")}`,
      );
    }

    if (result.credential) {
      console.log(
        "\n[ATENÇÃO] Credencial emitida uma única vez (armazenada apenas como hash SHA-256):",
      );
      console.log(`  credentialId: ${result.credential.credentialId}`);
      console.log(`  clientId:     ${result.serviceClient.clientId}`);
      console.log(`  clientSecret: ${result.credential.clientSecret}`);
      console.log(
        "Guarde o clientSecret no cofre/variáveis de ambiente do SGM. Ele não pode ser recuperado depois.",
      );
    } else {
      console.log("\nNenhuma nova credencial foi emitida nesta execução.");
    }
  } finally {
    if (prisma) {
      await prisma.$disconnect();
    }
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    console.error(
      `Falha no bootstrap do cliente de serviço: ${sanitizeErrorText(error?.message || error)}`,
    );
    process.exitCode = 1;
  });
}

