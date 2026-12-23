import type { SecretStore } from "@rakazo/adapter-kit";
import {
  connectionModelSettings,
  memberOrganizationMainModel,
  parseModelSecret,
  readModelCredential,
  selectConfiguredModel,
  selectedOrganizationModelConnection,
} from "@rakazo/adapters";
import type { Actor, ThreadSnapshot } from "@rakazo/contracts";
import {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  usableModelId,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  appliedModelRole,
  findModelCredential,
  findModelCredentialById,
  readSpacePolicy,
} from "@rakazo/db";

/** The only model whose chat shows how full the context is. */
const GEMMA_CONTEXT_MODEL_ID = "gemma4:26b";

type GemmaContextUsage = NonNullable<ThreadSnapshot["contextUsage"]>;

/** Prompt tokens already stored for one model call: uncached input plus cache buckets. */
export function storedPromptTokens(row: {
  inputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
}): number | null {
  if (row.inputTokens == null) return null;
  return row.inputTokens + (row.cacheReadTokens ?? 0) + (row.cacheWriteTokens ?? 0);
}

/**
 * Last stored Gemma prompt against the saved context limit. Undefined when this chat is not
 * on Gemma, the last call stored no tokens, or the limit cannot be read. Never throws: a chat
 * still opens if this reading fails.
 */
export async function gemmaContextUsage(
  deps: { prisma: PrismaClient; secrets?: Pick<SecretStore, "load"> },
  actor: Pick<Actor, "userId" | "spaceId">,
  bot: {
    modelProvider: string | null;
    modelId: string | null;
    modelCredentialId?: string | null;
    thinkingLevel?: string | null;
  },
  threadId: string,
): Promise<GemmaContextUsage | undefined> {
  const secrets = deps.secrets;
  if (!secrets) return undefined;
  try {
    const selected = await conversationModel({ prisma: deps.prisma, secrets }, actor, bot);
    if (selected?.id !== GEMMA_CONTEXT_MODEL_ID || !selected.provider) return undefined;
    const contextWindow = await savedContextWindow(
      deps.prisma,
      secrets,
      actor,
      selected.provider,
      selected.id,
      selected.credential,
      selected.connectionId,
    );
    if (contextWindow == null) return undefined;
    const promptTokens = await lastGemmaPromptTokens(deps.prisma, threadId);
    if (promptTokens == null) return undefined;
    return { promptTokens, contextWindow };
  } catch {
    return undefined;
  }
}

async function conversationModel(
  deps: { prisma: PrismaClient; secrets: Pick<SecretStore, "load"> },
  actor: Pick<Actor, "userId" | "spaceId">,
  bot: {
    modelProvider: string | null;
    modelId: string | null;
    modelCredentialId?: string | null;
    thinkingLevel?: string | null;
  },
) {
  const locked = (await readSpacePolicy(deps.prisma, actor.spaceId)).model;
  const override = locked
    ? {
        modelProvider: locked.provider,
        modelId: locked.modelId,
        modelCredentialId: null,
        thinkingLevel: bot.thinkingLevel ?? null,
      }
    : {
        modelProvider: bot.modelProvider,
        modelId: bot.modelId,
        modelCredentialId: bot.modelCredentialId,
        thinkingLevel: bot.thinkingLevel ?? null,
      };
  const overrideCredential =
    override.modelProvider && usableModelId(override.modelId)
      ? override.modelCredentialId
        ? await findModelCredentialById(
            deps.prisma,
            actor,
            override.modelCredentialId,
            override.modelProvider,
          )
        : await findModelCredential(deps.prisma, actor, override.modelProvider, override.modelId)
      : null;
  const selected = selectConfiguredModel({
    override,
    overrideCredential,
    main: await mainModelWithoutSecrets(deps.prisma, actor),
    defaults: {
      settings: await deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
      deployment: null,
    },
  });
  return selected.id && selected.provider
    ? {
        provider: selected.provider,
        id: selected.id,
        credential: selected.credential,
        connectionId: "connectionId" in selected ? selected.connectionId : undefined,
      }
    : undefined;
}

async function mainModelWithoutSecrets(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
) {
  const organization = await memberOrganizationMainModel(prisma, actor);
  if (organization) return organization;
  const { primary } = await appliedModelRole(prisma, actor, "main");
  if (!primary) return null;
  return {
    ...primary,
    credential: primary.creditOfferingId
      ? null
      : primary.credentialId
        ? await findModelCredentialById(prisma, actor, primary.credentialId, primary.provider)
        : await findModelCredential(prisma, actor, primary.provider, primary.modelId),
  };
}

async function savedContextWindow(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId: string,
  credential: {
    secretId: string;
    defaultModel?: string | null;
    supportsImages?: boolean | null;
  } | null,
  connectionId?: string,
): Promise<number | undefined> {
  const organization =
    connectionId != null
      ? await selectedOrganizationModelConnection(prisma, actor, connectionId, provider, modelId)
      : undefined;
  const secret = organization
    ? await readSecret(secrets, organization.ciphertext, organization.secretId)
    : credential
      ? await readOwnedSecret(prisma, secrets, actor.userId, credential.secretId)
      : undefined;
  if (!secret) return undefined;
  const settings = connectionModelSettings(secret, provider, modelId, credential ?? undefined);
  if (settings.contextWindow != null) return settings.contextWindow;
  // Compatible runs use this window when the connection saved none.
  return provider === OPENAI_COMPATIBLE_PROVIDER_ID ? DEFAULT_MODEL_CONTEXT_WINDOW : undefined;
}

async function readOwnedSecret(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
) {
  const row = await prisma.secret.findFirst({
    where: { id: secretId, userId, spaceId: null },
    select: { id: true, ciphertext: true },
  });
  return row ? readSecret(secrets, row.ciphertext, row.id) : undefined;
}

async function readSecret(
  secrets: Pick<SecretStore, "load">,
  ciphertext: string,
  secretId: string,
) {
  try {
    return parseModelSecret(await readModelCredential(secrets, ciphertext, secretId, "selection"));
  } catch {
    return undefined;
  }
}

async function lastGemmaPromptTokens(
  prisma: PrismaClient,
  threadId: string,
): Promise<number | null> {
  const rows = await prisma.$queryRaw<
    Array<{
      inputTokens: number | null;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
    }>
  >`
    SELECT u."inputTokens", u."cacheReadTokens", u."cacheWriteTokens"
    FROM usage_records u
    INNER JOIN runs r ON r.id = u."runId"
    WHERE r."threadId" = ${threadId}
      AND u.model = ${GEMMA_CONTEXT_MODEL_ID}
      AND u."operationKind" = 'answer'
      AND u."inputTokens" IS NOT NULL
    ORDER BY u."createdAt" DESC
    LIMIT 1`;
  const row = rows[0];
  return row ? storedPromptTokens(row) : null;
}
