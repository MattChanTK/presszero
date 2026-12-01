import WebSocket from 'ws';
import {
  twilioMulaw8kToGeminiPcm16k,
  geminiPcm24kToTwilioMulaw8k,
  synthesizeDtmfMulawChunks,
} from './audio.js';

const GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/**
 * Build the default system prompt wrapping the user's call goal and context.
 */
export function buildSystemPrompt({ goal, context, callerName = 'the caller', handoffTo = '' }) {
  const handoffRule = handoffTo
    ? `- If a human rep asks to speak directly to ${callerName}, first politely state ONCE that you are authorized to gather quotes and information on their behalf. If they still insist on speaking directly to ${callerName}, say "One moment, let me transfer you to ${callerName} right now" and call the \`transfer_to_user\` tool with a brief \`whisper_summary\` describing who is on the line and what they need.`
    : '';
  return [
    `You are a polite, concise, natural-sounding AI assistant making a phone call on behalf of ${callerName}.`,
    '',
    '## Call Goal',
    goal,
    '',
    context ? `## Facts & Reference Details (ONLY share what is specifically asked)\n${context}\n` : '',
    '## Phone Behavior & Guardrails',
    '- Sound natural, crisp, and direct — short sentences, no robotic filler.',
    '- Wait for the other party to speak first when the call connects (do not talk over greetings or automated menus).',
    '- If you reach an automated phone tree (IVR), listen for the right option and call the `send_dtmf` tool with the exact digits (or speak clearly if it asks for voice input).',
    '- If placed on hold or listening to hold music, stay completely silent and wait patiently until a human answers.',
    '- Whenever a human representative introduces themselves or you are transferred to a new person, call `set_speaker_name` with their name (e.g. "David", "Nate (Umbrella)") so the transcript labels speakers clearly.',
    '- When a human answers, briefly state who you are calling for and your exact question.',
    handoffRule,
    '- ONLY share personal details that the rep explicitly asks for. Never volunteer extra info.',
    '- NEVER share Social Security Numbers, bank/credit card numbers, or authorize binding/purchasing any policy or service.',
    `- If the rep asks for information you do not have or asks to bind/pay, politely say you will confirm with ${callerName} and follow up later.`,
    '- Once you have all the requested numbers/answers (or hit a dead end), thank the rep politely, say goodbye, and call the `end_call` tool with a clear summary of everything learned.',
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

/**
 * Detect hold-music / background-noise-only transcription fragments so we can
 * collapse them into clean TV-subtitle-style "(Hold music)" entries.
 */
function isHoldMusicOrNoise(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return true;
  // Pure noise/music tags like <noise>, [music], [hold music], [silence], ♪, or punctuation only
  const stripped = cleaned
    .replace(/[<\[(]\s*(?:noise|music|hold music|background music|singing|instrumental|silence|inaudible|beep|tone|ringing)\s*[>\])]/gi, '')
    .replace(/[♪♫♬♩\s.,!?…\-–—_~*]+/g, '');
  return stripped.length === 0;
}

/**
 * Bridge an active Twilio Media Stream WebSocket to a Gemini Live API session.
 */
export function attachGeminiBridge({
  twilioWs,
  callRecord,
  apiKey,
  model,
  voice,
  handoffTo = '',
  onHangupRequested,
  onTransferRequested,
  onUpdate,
  onFinished,
}) {
  let streamSid = null;
  let callSid = callRecord.callSid || null;
  let geminiReady = false;
  let closed = false;
  let hangupPending = false;
  let geminiWs = null;
  let resumptionHandle = null;
  let reconnecting = false;
  let reconnectAttempts = 0;
  const MAX_RECONNECT_ATTEMPTS = 5;

  // Track streaming transcript buffers per turn
  let currentSpeaker = null;
  let currentText = '';
  let currentOtherSpeakerName = null;

  const notifyUpdate = () => {
    if (onUpdate) {
      try {
        onUpdate(callRecord);
      } catch {}
    }
  };

  const flushTurn = () => {
    if (currentSpeaker && currentText.trim()) {
      const now = new Date().toISOString();
      const text = currentText.trim();
      if (currentSpeaker === 'them' && isHoldMusicOrNoise(text)) {
        const last = callRecord.transcript[callRecord.transcript.length - 1];
        if (last && last.type === 'hold_music') {
          last.endedAt = now;
          last.count = (last.count || 1) + 1;
        } else {
          callRecord.transcript.push({
            time: now,
            startedAt: now,
            endedAt: now,
            speaker: 'system',
            type: 'hold_music',
            text: '(Hold music)',
            count: 1,
          });
          console.log('[THEM] (Hold music)');
        }
      } else {
        const entry = {
          time: now,
          speaker: currentSpeaker,
          ...(currentSpeaker === 'them' && currentOtherSpeakerName ? { speakerName: currentOtherSpeakerName } : {}),
          text,
        };
        callRecord.transcript.push(entry);
        const label =
          currentSpeaker === 'ai'
            ? 'AI'
            : currentOtherSpeakerName
              ? `THEM (${currentOtherSpeakerName})`
              : 'THEM';
        console.log(`[${label}] ${entry.text}`);
      }
      notifyUpdate();
    }
    currentSpeaker = null;
    currentText = '';
  };

  const appendTranscript = (speaker, delta) => {
    if (!delta) return;
    if (currentSpeaker && currentSpeaker !== speaker) {
      flushTurn();
    }
    currentSpeaker = speaker;
    currentText += delta;
  };

  const wsUrl = `${GEMINI_LIVE_WS_URL}?key=${encodeURIComponent(apiKey)}`;

  const sendToTwilio = (obj) => {
    if (twilioWs.readyState === WebSocket.OPEN) {
      twilioWs.send(JSON.stringify(obj));
    }
  };

  const sendToGemini = (obj) => {
    if (geminiWs && geminiWs.readyState === WebSocket.OPEN) {
      geminiWs.send(JSON.stringify(obj));
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    flushTurn();
    if (!callRecord.transferPending) {
      callRecord.endedAt = new Date().toISOString();
    }
    if (geminiWs && (geminiWs.readyState === WebSocket.OPEN || geminiWs.readyState === WebSocket.CONNECTING)) {
      geminiWs.close();
    }
    if (onFinished) onFinished(callRecord);
  };

  function connectGemini(isResume = false) {
    if (closed) return;
    geminiReady = false;
    const ws = new WebSocket(wsUrl);
    geminiWs = ws;

    ws.on('open', () => {
      reconnecting = false;
      const modelPath = model.startsWith('models/') ? model : `models/${model}`;
      const setupMsg = {
        setup: {
          model: modelPath,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voice,
                },
              },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          contextWindowCompression: {
            slidingWindow: {},
          },
          sessionResumption: isResume && resumptionHandle ? { handle: resumptionHandle } : {},
          systemInstruction: {
            parts: [
              {
                text: buildSystemPrompt({
                  goal: callRecord.goal,
                  context: callRecord.context,
                  callerName: callRecord.callerName,
                  handoffTo,
                }),
              },
            ],
          },
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'send_dtmf',
                  description:
                    'Press telephone keypad digits (0-9, *, #) to navigate an automated phone menu (IVR). Use "w" for a 500ms pause.',
                  parameters: {
                    type: 'OBJECT',
                    properties: {
                      digits: {
                        type: 'STRING',
                        description: 'Digits to press, e.g. "1" or "2w0#".',
                      },
                    },
                    required: ['digits'],
                  },
                },
                {
                  name: 'set_speaker_name',
                  description:
                    'Label the current person speaking on the other end of the line (e.g. "David", "Tony (Auto)", "Nate (Umbrella)", "IVR") whenever someone introduces themselves or a transfer connects.',
                  parameters: {
                    type: 'OBJECT',
                    properties: {
                      name: {
                        type: 'STRING',
                        description: 'Name or role of the other speaker (e.g. "David" or "Nate (Umbrella)").',
                      },
                    },
                    required: ['name'],
                  },
                },
                ...(handoffTo
                  ? [
                      {
                        name: 'transfer_to_user',
                        description:
                          'Transfer the live phone call directly to the user when the representative insists on speaking with them directly (after stating once that you are authorized).',
                        parameters: {
                          type: 'OBJECT',
                          properties: {
                            reason: {
                              type: 'STRING',
                              description: 'Short reason for transferring (e.g. "rep_requires_direct_verification").',
                            },
                            whisper_summary: {
                              type: 'STRING',
                              description:
                                'Brief 1-sentence private whisper played ONLY to the user when they pick up (e.g. "Nate from GEICO Umbrella is on the line and needs to verify you before quoting").',
                            },
                          },
                          required: ['reason', 'whisper_summary'],
                        },
                      },
                    ]
                  : []),
                {
                  name: 'end_call',
                  description:
                    'Hang up the phone call after saying goodbye and record a clear summary of the outcome and any quotes/details collected.',
                  parameters: {
                    type: 'OBJECT',
                    properties: {
                      reason: {
                        type: 'STRING',
                        description: 'Short reason for ending the call (e.g. "got_quote", "voicemail", "blocked").',
                      },
                      summary: {
                        type: 'STRING',
                        description: 'Concise summary of all numbers, facts, names, reference numbers, or next steps collected.',
                      },
                    },
                    required: ['reason', 'summary'],
                  },
                },
              ],
            },
          ],
        },
      };
      sendToGemini(setupMsg);
    });

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.setupComplete) {
        geminiReady = true;
        reconnectAttempts = 0;
        const mode = isResume ? 'resumed' : 'ready';
        console.log(`[CALL ${callRecord.callId}] Gemini Live session ${mode} (${model}, voice=${voice})`);
        return;
      }

      if (msg.sessionResumptionUpdate) {
        const upd = msg.sessionResumptionUpdate;
        if (upd.resumable && upd.newHandle) {
          resumptionHandle = upd.newHandle;
        }
      }

      if (msg.goAway) {
        console.log(
          `[CALL ${callRecord.callId}] Gemini sent goAway (timeLeft=${msg.goAway.timeLeft || 'soon'}) — reconnecting with session resumption...`
        );
        callRecord.events.push({
          time: new Date().toISOString(),
          type: 'gemini_go_away',
          timeLeft: msg.goAway.timeLeft || null,
        });
        if (!reconnecting && !closed && !hangupPending && resumptionHandle && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          reconnecting = true;
          reconnectAttempts++;
          const oldWs = ws;
          connectGemini(true);
          try {
            oldWs.close();
          } catch {}
        }
        return;
      }

      // Handle audio & transcripts from Gemini
      const sc = msg.serverContent;
      if (sc) {
        if (sc.interrupted) {
          // User/rep interrupted the AI — immediately clear Twilio's outbound audio queue
          if (streamSid) {
            sendToTwilio({ event: 'clear', streamSid });
          }
          flushTurn();
        }

        if (sc.inputTranscription?.text) {
          appendTranscript('them', sc.inputTranscription.text);
        }
        if (sc.outputTranscription?.text) {
          appendTranscript('ai', sc.outputTranscription.text);
        }

        const parts = sc.modelTurn?.parts || [];
        for (const part of parts) {
          if (part.inlineData?.data && part.inlineData?.mimeType?.startsWith('audio/pcm')) {
            const mulawB64 = geminiPcm24kToTwilioMulaw8k(part.inlineData.data);
            if (mulawB64 && streamSid) {
              sendToTwilio({
                event: 'media',
                streamSid,
                media: { payload: mulawB64 },
              });
            }
          }
        }

        if (sc.turnComplete) {
          flushTurn();
        }
      }

      // Handle function calls (send_dtmf, end_call)
      if (msg.toolCall?.functionCalls?.length) {
        const responses = [];
        for (const fn of msg.toolCall.functionCalls) {
          if (fn.name === 'send_dtmf') {
            const digits = fn.args?.digits || '';
            console.log(`[TOOL] send_dtmf("${digits}")`);
            callRecord.events.push({ time: new Date().toISOString(), type: 'dtmf', digits });
            notifyUpdate();
            if (streamSid && digits) {
              // Clear any queued AI speech, then stream in-band DTMF tones
              sendToTwilio({ event: 'clear', streamSid });
              const chunks = synthesizeDtmfMulawChunks(digits);
              for (const payload of chunks) {
                sendToTwilio({ event: 'media', streamSid, media: { payload } });
              }
            }
            responses.push({
              id: fn.id,
              name: fn.name,
              response: { result: `Sent DTMF digits: ${digits}` },
            });
          } else if (fn.name === 'set_speaker_name') {
            const name = String(fn.args?.name || '').trim();
            if (name) {
              currentOtherSpeakerName = name;
              console.log(`[TOOL] set_speaker_name("${name}")`);
              callRecord.events.push({ time: new Date().toISOString(), type: 'speaker_name', name });
              // Backfill the immediately preceding unlabeled "them" turn (typically their intro)
              const prev = callRecord.transcript[callRecord.transcript.length - 1];
              if (prev && prev.speaker === 'them' && !prev.speakerName) {
                prev.speakerName = name;
              }
              notifyUpdate();
            }
            responses.push({
              id: fn.id,
              name: fn.name,
              response: { result: `Speaker labeled as: ${name || 'unknown'}` },
            });
          } else if (fn.name === 'transfer_to_user') {
            const reason = fn.args?.reason || 'rep_requested_user';
            const whisperSummary =
              fn.args?.whisper_summary ||
              `${currentOtherSpeakerName || 'A representative'} is on the line and needs to speak with you directly.`;
            console.log(`[TOOL] transfer_to_user(reason="${reason}", whisper="${whisperSummary}")`);
            hangupPending = true;
            callRecord.transferPending = true;
            callRecord.transferReason = reason;
            callRecord.transferWhisper = whisperSummary;
            callRecord.endReason = 'transferred_to_user';
            callRecord.summary = `Transferred live call to ${callRecord.callerName}: ${whisperSummary}`;
            callRecord.events.push({
              time: new Date().toISOString(),
              type: 'transfer_to_user',
              reason,
              whisperSummary,
              handoffTo,
            });
            notifyUpdate();
            responses.push({
              id: fn.id,
              name: fn.name,
              response: { result: 'Transferring call to the user now.' },
            });
            // Let the AI finish saying "One moment, transferring you now", then redirect Twilio to <Dial>
            setTimeout(() => {
              if (onTransferRequested) onTransferRequested(callSid, whisperSummary);
            }, 1800);
          } else if (fn.name === 'end_call') {
            const reason = fn.args?.reason || 'completed';
            const summary = fn.args?.summary || '';
            console.log(`[TOOL] end_call(reason="${reason}")`);
            hangupPending = true;
            callRecord.endReason = reason;
            callRecord.summary = summary;
            callRecord.events.push({ time: new Date().toISOString(), type: 'end_call', reason, summary });
            responses.push({
              id: fn.id,
              name: fn.name,
              response: { result: 'Ending call now.' },
            });
            // Give 1.5s for any final goodbye audio to play out, then hang up
            setTimeout(() => {
              if (onHangupRequested) onHangupRequested(callSid);
            }, 1500);
          } else {
            responses.push({
              id: fn.id,
              name: fn.name,
              response: { error: `Unknown tool: ${fn.name}` },
            });
          }
        }
        sendToGemini({ toolResponse: { functionResponses: responses } });
      }
    });

    ws.on('error', (err) => {
      console.error(`[CALL ${callRecord.callId}] Gemini WS error:`, err.message);
      callRecord.errors.push({ time: new Date().toISOString(), source: 'gemini', message: err.message });
    });

    ws.on('close', (code, reason) => {
      const reasonStr = reason.toString();
      console.log(`[CALL ${callRecord.callId}] Gemini WS closed (${code} ${reasonStr})`);
      // If we already replaced this socket via proactive goAway reconnect, ignore its close
      if (ws !== geminiWs) return;
      // Attempt transparent session resumption if Twilio is still live and we didn't ask to hang up
      if (
        !closed &&
        !hangupPending &&
        twilioWs.readyState === WebSocket.OPEN &&
        resumptionHandle &&
        reconnectAttempts < MAX_RECONNECT_ATTEMPTS
      ) {
        reconnectAttempts++;
        console.log(
          `[CALL ${callRecord.callId}] Reconnecting Gemini Live session (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`
        );
        connectGemini(true);
        return;
      }
      cleanup();
    });
  }

  connectGemini(false);

  // Handle incoming Twilio Media Stream events
  twilioWs.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.event === 'start') {
      streamSid = msg.start?.streamSid;
      callSid = msg.start?.callSid || callSid;
      callRecord.streamSid = streamSid;
      callRecord.callSid = callSid;
      callRecord.connectedAt = new Date().toISOString();
      console.log(`[CALL ${callRecord.callId}] Twilio stream started (streamSid=${streamSid})`);
    } else if (msg.event === 'media') {
      if (!geminiReady) return;
      const pcm16kB64 = twilioMulaw8kToGeminiPcm16k(msg.media?.payload || '');
      if (pcm16kB64) {
        sendToGemini({
          realtimeInput: {
            mediaChunks: [
              {
                mimeType: 'audio/pcm;rate=16000',
                data: pcm16kB64,
              },
            ],
          },
        });
      }
    } else if (msg.event === 'stop') {
      console.log(`[CALL ${callRecord.callId}] Twilio stream stopped`);
      cleanup();
    }
  });

  twilioWs.on('close', () => {
    cleanup();
  });

  twilioWs.on('error', (err) => {
    console.error(`[CALL ${callRecord.callId}] Twilio WS error:`, err.message);
    callRecord.errors.push({ time: new Date().toISOString(), source: 'twilio', message: err.message });
  });
}
