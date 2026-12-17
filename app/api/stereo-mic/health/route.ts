import { NextResponse } from 'next/server';
import { checkLocalWhisper, LocalTranscriptionError } from '../../../../lib/server/transcription/local-whisper';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Diagnostics has no active session or DB writes. Share the existing loopback-only check.
export async function GET(request: Request) {
  try {
    const { model, provider } = await checkLocalWhisper(request.signal);
    return NextResponse.json({ ready: true, model, provider }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ ready: false, error: error instanceof LocalTranscriptionError ? error.message : 'ローカルWhisperの状態を確認できませんでした。' },
      { status: error instanceof LocalTranscriptionError ? error.status : 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
