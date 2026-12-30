import type { RunnerContext, RunnerFactory } from '@voiden/sdk/runner'
import { validateAgainstSpec } from './lib/openapiValidationEngine'
import { extractOpenAPIValidationFromDoc, parseBody, type OpenAPIValidationContext, type OpenAPIValidationResult } from './lib/pipelineHook'
import { loadSpec } from './lib/loadSpec'

/**
 * openapi-import in voiden-runner: checks each HTTP request and its response against an OpenAPI
 * spec, with the same engine as the app, and leaves the outcome in
 * `responseState.metadata.openAPIValidation` for the runner to report.
 *
 * The runner sets `editor.__cliContract`: `spec` is the parsed `--contract` spec, used for every
 * request. Without it, a request is checked against the spec its own section links to.
 */
interface CliContract {
  name?: string
  spec?: any
  projectRoot?: string
}

const KEY = 'openApiContract'

/** What was sent, after {{variables}} were filled in. `requestState` still has the template. */
function toValidationContext(requestState: any, responseState: any): OpenAPIValidationContext {
  const sent = responseState.requestMeta ?? {}
  const url: string = sent.url ?? requestState.url
  const headers: { key: string; value: string }[] = sent.headers ?? []
  // A multipart body's Content-Type is added while sending, so it is not in the headers.
  const contentType = headers.find((h) => h.key.toLowerCase() === 'content-type')?.value ?? sent.bodyContentType ?? undefined
  const { pathname, searchParams } = new URL(url)
  return {
    request: {
      method: sent.method ?? requestState.method ?? 'GET',
      path: pathname,
      url,
      headers,
      query: [...searchParams].map(([key, value]) => ({ key, value })) as any,
      body: parseBody(sent.body, contentType ?? 'application/json'),
      contentType,
    },
    response: {
      status: responseState.status,
      statusText: responseState.statusText,
      headers: responseState.headers ?? [],
      body: responseState.body,
      contentType: responseState.contentType,
    },
  }
}

/** A test that sends a bad request on purpose gets a 4xx: that is the API keeping its contract. */
function forgiveRejectedRequest(result: OpenAPIValidationResult, status: number): OpenAPIValidationResult {
  if (status < 400 || status > 499 || result.notInSpec) return result
  const ofRequest = (error: { path?: string }) => error.path?.startsWith('request.') === true
  const errors = result.errors.filter((error) => !ofRequest(error))
  return {
    ...result,
    errors,
    passed: errors.length === 0,
    warnings: [...result.warnings, ...result.errors.filter(ofRequest).map(({ message, path }) => ({ type: 'missing-field' as const, message, path }))],
  }
}

const createOpenApiRunner: RunnerFactory = (context: RunnerContext) => ({
  onload() {
    context.pipeline.registerHook('pre-processing', async (ctx: any) => {
      const contract: CliContract = ctx.editor?.__cliContract ?? {}
      const link = contract.spec ? null : extractOpenAPIValidationFromDoc(ctx.editor?.getJSON?.())
      if (!contract.spec && !link) return
      ctx.requestState.metadata = { ...ctx.requestState.metadata, [KEY]: { contract, link } }
    }, 5)

    context.pipeline.registerHook('post-processing', async (ctx: any) => {
      const { requestState, responseState } = ctx
      const found = requestState?.metadata?.[KEY] ?? ctx.metadata?.[KEY]
      if (!found || !responseState?.status || responseState.error) return
      if (!['rest', 'http', 'https'].includes(responseState.protocol ?? 'rest')) return

      const { contract, link } = found as { contract: CliContract; link: ReturnType<typeof extractOpenAPIValidationFromDoc> }
      const name = contract.spec ? contract.name : link!.specFilePath
      responseState.metadata ??= {}
      try {
        const spec = contract.spec ?? (await loadSpec(link!.specFilePath!, contract.projectRoot))
        const result = validateAgainstSpec(spec, toValidationContext(requestState, responseState))
        responseState.metadata.openAPIValidation = { spec: name, ...forgiveRejectedRequest(result, responseState.status) }
      } catch (error: any) {
        responseState.metadata.openAPIValidation = { spec: name, error: error?.message ?? String(error) }
      }
    }, 60)
  },
})

export default createOpenApiRunner
