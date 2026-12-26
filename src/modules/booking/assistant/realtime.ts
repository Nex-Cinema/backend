import {
  cinemaTools,
  filmConversation,
  myAccountSummaryTool,
  myBookingsTool,
  phoneInstructions,
  prepareBookingTool,
  selectSeatsTool,
  endCallTool,
  waitTool,
} from './conversation';
import { MAX_SEATS_PER_BOOKING } from '../../../shared/booking.constants';
import { beginHealth } from './health';
import { AppError } from '../../../utils/errors';
import { assistantRequest } from './upstream';

export const realtimeEnabled = () => Boolean(process.env.NEX_REALTIME_API_KEY?.trim());

// Structured hints for short Vietnamese phrases ("hai vé" was frequently
// transcribed as "thay vé"). Supply the whole range, never a chosen count.
const partySizes = ['một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám']
  .slice(0, MAX_SEATS_PER_BOOKING).map(size => size + ' vé');

export const realtimeConfig = (isCustomer = true) => {
  const model = process.env.NEX_REALTIME_MODEL || 'gpt-realtime-2.1';
  const personalTools = isCustomer
    ? [myBookingsTool, myAccountSummaryTool].map(tool => ({
        ...tool,
        description: tool.description + ' Trước khi gọi, nói ngay 2–4 tiếng trong kênh commentary. Gọi ngay cùng lượt.',
      }))
    : [];
  return {
    type: 'realtime', model,
    ...(model.startsWith('gpt-realtime-2') && { reasoning: { effort: 'minimal' } }),
    include: ['item.input_audio_transcription.logprobs'],
    instructions: filmConversation() + '\n\n' + phoneInstructions,
    audio: {
      input: {
        // A vocabulary prompt was echoed verbatim as caller speech on quiet
        // mobile input. Keep ASR independent from catalogue and booking data.
        transcription: { model: 'gpt-transcribe', language: 'vi', keywords: ['vé', 'ghế', 'hoạt hình', ...partySizes] },
        // Browsers also apply echo cancellation and noise suppression. Give
        // soft speech and a short mid-sentence pause room to survive both.
        noise_reduction: { type: 'near_field', strength: 0.55 },
        turn_detection: {
          type: 'server_vad', threshold: 0.5, prefix_padding_ms: 480, silence_duration_ms: 520,
          interrupt_response: true, create_response: true,
        },
      },
      output: { voice: 'marin', speed: 1.1 },
    },
    // Keep spoken updates out of text chat and the silent wait tool.
    tools: [...cinemaTools.map(tool => ({
      ...tool, description: tool.description + ' Trước khi gọi, nói ngay 2–4 tiếng trong kênh commentary. Gọi ngay cùng lượt.',
    })), ...personalTools, waitTool, prepareBookingTool, selectSeatsTool, endCallTool],
    tool_choice: 'auto',
  };
};

export const createCall = async (offer: string, isCustomer = true) => {
  if (!realtimeEnabled()) throw new AppError('Cuộc gọi trực tiếp chưa được bật.', 503);
  const form = new FormData();
  form.set('sdp', offer);
  form.set('session', JSON.stringify(realtimeConfig(isCustomer)));
  try {
    const upstream = await assistantRequest('realtime', 'https://api.openai.com/v1/realtime/calls', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.NEX_REALTIME_API_KEY}` },
      body: form, signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
    const sdp = await upstream.text();
    if (!sdp.startsWith('v=0')) throw new Error();
    return { sdp, health: beginHealth() };
  } catch {
    // Do not include provider errors, tokens or SDP in errors/logs.
    throw new AppError('Chưa thể kết nối cuộc gọi. Bạn có thể dùng mic thông thường hoặc nhắn tin.', 503);
  }
};
