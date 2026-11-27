/**
 * Config schema for @fgfg163/dsh-basic-memory.
 *
 * ## Why one package, not two
 *
 * Capture and recall share the same server, the same project and the same MCP
 * session. Splitting them would mean two copies of the endpoint, two credential
 * lookups and two connection pools, and the settings form would show the same
 * three fields twice. The two halves are separate BLOCKS here, each with its own
 * switch, so a machine can capture without recalling (or the reverse) without a
 * second package.
 *
 * ## Why every field is volatile
 *
 * The Settings service only renders volatile fields as live form inputs, and a
 * volatile update re-reads the value in place instead of remounting the plugin
 * fiber. Each read site goes through `settings()` / `configFor()`, so a form
 * save takes effect on the next turn without a restart.
 */
import z from '@deepseek-ai/schemastery'

export const Config = z
  .object({
    /** Basic Memory MCP endpoint (the `/mcp` path of the streamable-http server). */
    url: z.string().default('http://100.120.120.160:8765/mcp').volatile(),

    /** Target Basic Memory project name. Empty means the server default. */
    project: z.string().default('main').volatile(),

    /** Timeout for one MCP request, in milliseconds. */
    timeoutMs: z.number().step(1).min(1000).max(120_000).default(15_000).volatile(),

    /** `ctx.logger` verbosity. */
    debug: z.boolean().default(false).volatile(),

    /** The writing half. */
    capture: z
      .object({
        /** Master switch for capture. */
        enabled: z.boolean().default(true).volatile(),
        /** Record the user's prompts. */
        captureUser: z.boolean().default(true).volatile(),
        /** Record the assistant's reply for each turn. */
        captureAssistant: z.boolean().default(true).volatile(),
        /**
         * Character ceiling for one recorded prompt or reply.
         *
         * A transcript is for finding things again, not for replaying them: the
         * full text stays in DSH's own session log. 600 keeps a day's note to a
         * few hundred lines while still carrying the point of each message.
         */
        maxChars: z.number().step(1).min(40).max(8000).default(600).volatile(),
        /**
         * How long to wait after a turn settles before writing, in milliseconds.
         *
         * Batching one write per turn keeps the request count at one per reply
         * instead of one per streaming chunk. The write is fire-and-forget, so
         * this only delays the note, never the conversation.
         */
        flushDelayMs: z.number().step(1).min(0).max(60_000).default(1200).volatile(),
        /** Write one line per day into `dsh/index.md`, linking each day's notes. */
        maintainIndex: z.boolean().default(true).volatile(),
      })
      .loose(),

    /** The reading half. */
    recall: z
      .object({
        /** Master switch for recall. Off by default: see the note below. */
        enabled: z.boolean().default(false).volatile(),
        /** Result count asked from the server. */
        limit: z.number().step(1).min(1).max(20).default(5).volatile(),
        /** Character ceiling for the whole injected block. */
        maxChars: z.number().step(1).min(200).max(20_000).default(3000).volatile(),
        /** Character ceiling for ONE recalled note. */
        entryMaxChars: z.number().step(1).min(40).max(8000).default(500).volatile(),
        /** Prompts shorter than this skip recall entirely. */
        minQueryChars: z.number().step(1).min(0).max(500).default(8).volatile(),
        /**
         * Note types EXCLUDED from recall, comma-separated.
         *
         * `transcript` is here by default and that is the important decision in
         * this block. The capture half writes one note per workspace per day, and
         * a busy day runs to a hundred lines. `bm_search` ranks NOTES, not lines,
         * so a transcript competes with a three-line decision note on equal
         * footing, wins on keyword density, and drags a hundred lines of
         * chatter into the prompt. Excluding the transcripts keeps recall useful:
         * the daily notes stay searchable by hand, they just do not crowd the
         * automatic context.
         */
        excludeTypes: z.string().default('transcript').volatile(),
        /** Where the block lands relative to the user prompt: `after` or `before`. */
        placement: z.string().default('after').volatile(),
        /**
         * What to do when `@fgfg163/dsh-prompt-slot` is NOT installed.
         *
         * The block normally rides the slot service's channel, which never writes
         * to the session log. Without it the only remaining place is a
         * `user/message` in `decision.messages` — logged, and therefore part of
         * the conversation history forever. `off` (default) keeps the log clean
         * and simply skips recall in such a profile.
         */
        withoutSlot: z.string().default('off').volatile(),
        /** Fetch timeout in milliseconds. */
        fetchTimeoutMs: z.number().step(1).min(200).max(60_000).default(2500).volatile(),
        /** Character ceiling for the query taken from the user prompt. */
        queryMaxChars: z.number().step(1).min(50).max(4000).default(600).volatile(),
        /** Prepend a heading line to the block. */
        header: z.string().default('## 相关记忆（Basic Memory 自动召回）').volatile(),
      })
      .loose(),
  })
  .loose()
