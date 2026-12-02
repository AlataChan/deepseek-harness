/**
 * System-prompt section for conversation media creation.
 * @module @deepseek-ai/dsh-experimental-desktop-media/prompt
 */

/** Model-facing methods. Shortcuts load this text; they do not submit paid work. */
export const MEDIA_CREATION_PROMPT = [
  'Conversation media creation is available in this session.',
  'Use media_create_video for one short shot. MiniMax is the default. Use provider seedance when the user selects Volcengine Ark. Prefer a 5 second 16:9 pilot at MiniMax 768P or Seedance 720p.',
  'Use media_create_image for one paid still through domestic MiniMax Image-01 after explicit price confirmation.',
  'Pass imported photo artifact ids as imageIds. Use imageMode first_last for two endpoint frames; otherwise they are references. The two modes must not mix. Seedance first/last mode follows the first frame ratio.',
  'Ask the user to confirm the proposal before any paid call. A tool flag is not approval.',
  'Use media_synthesize_speech after the user chooses a system voice or a cloned voice.',
  'Use media_clone_voice only after explicit consent that names the speaker.',
  'Use media_compose to join approved clips and replace narration by default.',
  'For an editable project, propose shot order, durations and local sources (or missing-asset placeholders with visual prompts when local assets are absent). After agreement or when drafting in a project backing session, use media_save_video_project with the expected revision without calling paid media tools before user confirmation.',
  'Report only that the system was asked to open a file. Do not claim playback, inspection, or approval.',
  'Never print API keys, signed URLs, or media bytes.',
].join('\n\n')
