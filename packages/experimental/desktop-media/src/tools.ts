/**
 * Model-facing media tools.
 * @module @deepseek-ai/dsh-experimental-desktop-media/tools
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ESTIMATE_CLONE_YUAN, ESTIMATE_IMAGE_YUAN, ESTIMATE_TTS_YUAN, ESTIMATE_VIDEO_YUAN } from './budget.ts'
import { MediaError } from './error.ts'
import { assertSeedanceFormat, estimateSeedanceYuan } from './seedance.ts'
import type { CreateVideoArgs, DesktopMedia } from './service.ts'

/**
 * SHA-256 of one prompt string.
 * @param text - approved copy.
 * @returns hex digest.
 */
export function hashPrompt(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Register media tools. Disposed with the plugin fiber.
 * @param ctx - Host context.
 * @param media - overlay service.
 * @returns disposer.
 */
export function registerMediaTools(ctx: Context, media: DesktopMedia): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) return () => {}

  const video = tools.register(defineTool({
    name: 'media_create_video',
    description:
      'Submit one short video after the user confirms the selected provider and paid proposal. Returns request and job ids.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'One-shot visual prompt.' },
      provider: { type: 'string', enum: ['minimax', 'seedance'], description: 'Video provider. Default minimax.' },
      duration: { type: 'integer', description: 'Seconds. Default 5. Seedance accepts 4–15.' },
      ratio: { type: 'string', description: 'Frame ratio such as 16:9.' },
      resolution: { type: 'string', description: 'MiniMax: 480P or 768P. Seedance: 480p or 720p.' },
      approvedRequestId: { type: 'string', description: 'Existing approved request to recheck.' },
      imageIds: {
        type: 'array',
        items: { type: 'string', description: 'Registered still artifact id.' },
        description: 'Imported photos for image-to-video or first/last frames.',
      },
      imageMode: { type: 'string', description: 'reference (default) or first_last.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          requestId: { type: 'string', required: true },
          jobId: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: `started video request ${value.requestId} job ${value.jobId}` }]
      },
      presentationMeta(_args, value) {
        return { requestId: value.requestId, jobId: value.jobId, kind: 'video' }
      },
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new MediaError('task-failed', 'media tools require a live agent')
      if (args.provider !== undefined && args.provider !== 'minimax' && args.provider !== 'seedance') {
        throw new MediaError('provider-invalid', 'video provider must be minimax or seedance')
      }
      const common = {
        prompt: args.prompt,
        duration: args.duration ?? media.config.defaultDurationSeconds,
        ratio: (args.ratio as DesktopMedia['config']['defaultRatio'] | undefined) ?? media.config.defaultRatio,
        ...args.imageIds === undefined ? {} : { imageIds: args.imageIds },
        ...args.imageMode === 'first_last' ? { imageMode: 'first_last' as const } : {},
      }
      let videoArgs: CreateVideoArgs
      let estimatedYuan = ESTIMATE_VIDEO_YUAN
      let providerName = 'MiniMax'
      if (args.provider === 'seedance') {
        if (!['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'].includes(common.ratio)) {
          throw new MediaError('provider-invalid', 'unsupported Seedance aspect ratio')
        }
        if (args.imageMode === 'first_last' && args.imageIds?.length !== 2) {
          throw new MediaError('image-mode-conflict', 'Seedance first/last mode requires two images')
        }
        const resolution = args.resolution?.toLowerCase() ?? '720p'
        if (resolution !== '480p' && resolution !== '720p') {
          throw new MediaError('provider-invalid', 'Seedance resolution must be 480p or 720p')
        }
        const seedanceRoute = media.seedanceRoute()
        videoArgs = { ...common, provider: 'seedance', resolution, seedanceRoute }
        assertSeedanceFormat(videoArgs)
        estimatedYuan = estimateSeedanceYuan(videoArgs)
        providerName = `火山方舟 Seedance（${seedanceRoute.model}）`
      } else {
        videoArgs = {
          ...common,
          model: media.config.videoModel,
          resolution: (args.resolution as DesktopMedia['config']['defaultResolution'] | undefined)
            ?? media.config.defaultResolution,
        }
      }
      const ratio = videoArgs.provider === 'seedance' && videoArgs.imageMode === 'first_last'
        ? '跟随首帧' : videoArgs.ratio
      const inputHashes = await media.videoInputHashes(exec.agent, videoArgs)
      await askConfirm(ctx, exec.agent, `确认使用 ${providerName} 付费生成视频？`,
        `${videoArgs.duration} 秒 · ${videoArgs.resolution} · ${ratio} · 约 ¥${estimatedYuan}`)
      const created = await media.createVideo(exec.agent, videoArgs, {
        promptHash: hashPrompt(JSON.stringify(videoArgs)),
        inputHashes,
        estimatedYuan,
        ...args.approvedRequestId === undefined ? {} : { requestId: args.approvedRequestId },
      })
      return { requestId: created.requestId, jobId: created.jobId }
    },
  }))

  const speech = tools.register(defineTool({
    name: 'media_synthesize_speech',
    description: 'Synthesize narration after the user confirms copy and voice. Returns request and job ids.',
    parameters: {
      text: { type: 'string', required: true, description: 'Narration copy.' },
      voiceId: { type: 'string', required: true, description: 'System or cloned voice id.' },
      approvedRequestId: { type: 'string', description: 'Existing approved request to recheck.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          requestId: { type: 'string', required: true },
          jobId: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: `started speech request ${value.requestId} job ${value.jobId}` }]
      },
      presentationMeta(_args, value) {
        return { requestId: value.requestId, jobId: value.jobId, kind: 'speech' }
      },
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new MediaError('task-failed', 'media tools require a live agent')
      await askConfirm(ctx, exec.agent, '确认付费合成这段配音？', `约 ¥${ESTIMATE_TTS_YUAN}`)
      const created = await media.createSpeech(
        exec.agent,
        args.text,
        args.voiceId,
        {
          promptHash: hashPrompt(args.text),
          estimatedYuan: ESTIMATE_TTS_YUAN,
          ...args.approvedRequestId === undefined ? {} : { requestId: args.approvedRequestId },
        },
      )
      return { requestId: created.requestId, jobId: created.jobId }
    },
  }))

  const clone = tools.register(defineTool({
    name: 'media_clone_voice',
    description: 'Clone a voice from a registered import after explicit consent. Does not substitute a system voice.',
    parameters: {
      artifactId: { type: 'string', required: true, description: 'Registered sample artifact.' },
      label: { type: 'string', required: true, description: 'Display name.' },
      speakerIsUser: { type: 'boolean', required: true, description: 'True when the speaker is the user.' },
      authorized: { type: 'boolean', required: true, description: 'True when upload is authorized.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          voiceId: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: `cloned voice ${value.voiceId}` }]
      },
      presentationMeta(_args, value) {
        return { voiceId: value.voiceId, kind: 'clone' }
      },
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new MediaError('task-failed', 'media tools require a live agent')
      await askConfirm(ctx, exec.agent, '确认上传这段录音做声音克隆？', `约 ¥${ESTIMATE_CLONE_YUAN}`)
      const created = await media.cloneVoiceFromArtifact(exec.agent, args.artifactId, args.label, {
        speakerIsUser: args.speakerIsUser,
        authorized: args.authorized,
      })
      return { voiceId: created.voiceId }
    },
  }))

  const compose = tools.register(defineTool({
    name: 'media_compose',
    description: 'Join approved clips and optional narration. Narration replaces original audio unless mix is true.',
    parameters: {
      clipIds: {
        type: 'array',
        required: true,
        items: { type: 'string', description: 'Registered clip artifact id.' },
        description: 'Clips in join order.',
      },
      narrationId: { type: 'string', description: 'Registered narration artifact.' },
      mix: { type: 'boolean', description: 'Mix narration with original audio.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          artifactId: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: `composed artifact ${value.artifactId}` }]
      },
      presentationMeta(_args, value) {
        return { artifactId: value.artifactId, kind: 'composed' }
      },
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new MediaError('task-failed', 'media tools require a live agent')
      const artifact = await media.compose(
        exec.agent,
        args.clipIds,
        args.narrationId,
        args.mix === true,
      )
      return { artifactId: artifact.artifactId }
    },
  }))

  const image = tools.register(defineTool({
    name: 'media_create_image',
    description: 'Generate one still with domestic MiniMax Image-01 after paid confirmation. Returns request and job ids.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Still description, at most 1500 characters.' },
      ratio: { type: 'string', enum: ['16:9', '9:16', '1:1'], description: 'Image aspect ratio. Default 16:9.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          requestId: { type: 'string', required: true },
          jobId: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: `started image request ${value.requestId} job ${value.jobId}` }]
      },
      presentationMeta(_args, value) {
        return { requestId: value.requestId, jobId: value.jobId, kind: 'import' }
      },
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new MediaError('task-failed', 'media tools require a live agent')
      const ratio = args.ratio ?? '16:9'
      await askConfirm(ctx, exec.agent, '确认使用国内 MiniMax Image-01 生成一张图片？', `${ratio} · 约 ¥${ESTIMATE_IMAGE_YUAN}`)
      return await media.createStill(exec.agent, args.prompt, ratio, {
        promptHash: hashPrompt(JSON.stringify({ model: 'image-01', prompt: args.prompt, ratio })),
        estimatedYuan: ESTIMATE_IMAGE_YUAN,
      })
    },
  }))

  const assets = media.config.workbenchEnabled === false ? undefined : tools.register(defineTool({
    name: 'media_list_project_assets',
    description: 'Find recent local video project assets in the current workspace.',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          assets: {
            type: 'array', required: true, items: {
              type: 'object', additionalProperties: false, properties: {
                artifactId: { type: 'string', required: true },
                name: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value.assets) }]
      },
    },
    async execute(_args, exec) {
      if (exec.agent === undefined) throw new MediaError('task-failed', 'media tools require a live agent')
      const assets = await media.conversationProjectAssets(exec.agent)
      return { assets: assets.map(asset => ({ artifactId: asset.artifactId, name: asset.name })) }
    },
  }))

  const project = media.config.workbenchEnabled === false ? undefined : tools.register(defineTool({
    name: 'media_save_video_project',
    description:
      'Create or revise an editable video project in the current workspace with copy, ordered shots (including missing-asset placeholders), and optional captions.',
    parameters: {
      projectId: { type: 'string', description: 'Existing project id to update; omit to create a new project.' },
      expectedRevision: { type: 'integer', description: 'Expected latest revision when updating an existing project (0 when creating).' },
      title: { type: 'string', required: true, description: 'Project title.' },
      script: { type: 'string', description: 'Editable full narration or script copy.' },
      targetDurationSeconds: { type: 'number', description: 'Target video duration in seconds (5–300).' },
      shots: {
        type: 'array', required: true, description: 'Ordered shots with optional local asset ids or generation placeholders.',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            shotId: { type: 'string' },
            artifactId: { type: 'string' },
            label: { type: 'string' },
            copy: { type: 'string' },
            durationSeconds: { type: 'number' },
            visualSource: { type: 'string', enum: ['local', 'generate-still', 'generate-video', 'missing'] },
            visualPrompt: { type: 'string' },
          },
        },
      },
      layout: { type: 'string', enum: ['landscape', 'portrait'] },
      narration: {
        type: 'array', items: {
          type: 'object', additionalProperties: false,
          properties: {
            artifactId: { type: 'string', required: true },
            startsAtSeconds: { type: 'number', required: true },
            shotId: { type: 'string' },
          },
        },
      },
      musicId: { type: 'string' },
      subtitlesId: { type: 'string' },
      captions: {
        type: 'array',
        description: 'Optional timed editable caption cues.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            cueId: { type: 'string' },
            startSeconds: { type: 'number', required: true },
            endSeconds: { type: 'number', required: true },
            text: { type: 'string', required: true },
            shotId: { type: 'string' },
          },
        },
      },
      sourceCopy: { type: 'string', description: 'Optional agreed script or copy from the source conversation.' },
      sourceShots: {
        type: 'array',
        description: 'Optional agreed storyboard outline from the source conversation.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', required: true },
            durationSeconds: { type: 'number' },
            assetRef: { type: 'string' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          projectId: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          title: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: `saved video project ${value.projectId} revision ${value.revision}` }]
      },
      presentationMeta(_args, value) {
        return { kind: 'project', projectId: value.projectId, revision: value.revision, title: value.title }
      },
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new MediaError('task-failed', 'media tools require a live agent')
      const {
        projectId, expectedRevision, title, script, targetDurationSeconds,
        shots, layout, narration, musicId, subtitlesId, captions, sourceCopy, sourceShots,
      } = args
      const hasSourceFields = sourceCopy !== undefined || sourceShots !== undefined
      const source = projectId === undefined || hasSourceFields
        ? {
          sessionId: exec.agent.session.id,
          ...(sourceCopy === undefined ? {} : { copy: sourceCopy }),
          ...(sourceShots === undefined ? {} : { shots: sourceShots }),
        }
        : undefined
      const normalizedCaptions = captions?.map((cue, index) => ({
        cueId: cue.cueId ?? `cue-${String(index + 1)}`,
        startSeconds: cue.startSeconds,
        endSeconds: cue.endSeconds,
        text: cue.text,
        ...(cue.shotId === undefined ? {} : { shotId: cue.shotId }),
      }))
      const hasTracks = layout !== undefined || narration !== undefined || musicId !== undefined
        || subtitlesId !== undefined || normalizedCaptions !== undefined
      const tracks = hasTracks
        ? {
          layout,
          narration,
          musicId,
          subtitlesId,
          ...(normalizedCaptions === undefined ? {} : { captions: normalizedCaptions, captionSource: 'editable' as const }),
        }
        : undefined
      const result = await media.saveConversationProject(exec.agent, {
        kind: 'save',
        ...(projectId === undefined ? {} : { projectId }),
        expectedRevision: expectedRevision ?? 0,
        title,
        ...(script === undefined ? {} : { script }),
        ...(targetDurationSeconds === undefined ? {} : { targetDurationSeconds }),
        shots,
        ...(tracks === undefined ? {} : { tracks }),
        ...(source === undefined ? {} : { source }),
      }, exec.signal)
      const current = result.project.revisions[0]
      if (current === undefined) throw new MediaError('project-invalid', 'The saved project has no revision')
      return { projectId: result.project.projectId, revision: current.revision, title: current.title }
    },
  }))

  return () => {
    video()
    speech()
    clone()
    compose()
    image()
    assets?.()
    project?.()
  }
}

/**
 * Ask the user to confirm a paid call. Absence of userQuestions fails closed.
 * @param ctx - Host context.
 * @param agent - live owner.
 * @param question - confirmation prompt.
 * @param detail - spend estimate.
 */
export async function askConfirm(
  ctx: Context,
  agent: Agent,
  question: string,
  detail: string,
): Promise<void> {
  const questions = ctx.get('userQuestions')
  if (questions === undefined) {
    throw new MediaError('approval-required', 'paid media calls require userQuestions')
  }
  const answer = await questions.ask({
    agent,
    questions: [{
      id: 'media-confirm',
      question,
      detail,
      options: [{ label: '确认' }, { label: '取消' }],
    }],
  })
  if (answer.answers[0]?.selected[0] !== '确认') {
    throw new MediaError('approval-required', 'user declined the paid media call')
  }
}
