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
export function buildSystemPrompt({ goal, context, callerName = 'the caller' }) {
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
    '- ONLY share personal details that the rep explicitly asks for. Never volunteer extra info.',
    '- NEVER share Social Security Numbers, bank/credit card numbers, or authorize binding/purchasing any policy or service.',
    `- If the rep asks for information you do not have or asks to bind/pay, politely say you will confirm with ${callerName} and follow up later.`,
    '- Once you have all the requested numbers/answers (or hit a dead end), thank the rep politely, say goodbye, and call the `end_call` tool with a clear summary of everything learned.',
  ].join('\n');
}

/**
 * Classify non-speech transcription fragments so only actual music logs as
 * "(Hold music)" while pure silence/noise/punctuation is ignored.
 */
export function classifyNonSpeech(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return 'silence';
  const withoutNoiseOrSilence = cleaned.replace(
    /[<\[(]\s*(?:noise|silence|inaudible|beep|tone|ringing)\s*[>\])]/gi,
    ''
  );
  if (withoutNoiseOrSilence.replace(/[\s.,!?…\-–—_~*]+/g, '').length === 0) return 'silence';
  const withoutMusic = withoutNoiseOrSilence.replace(
    /[<\[(]\s*(?:music|hold music|background music|singing|instrumental)\s*[>\])]/gi,
    ''
  );
  if (withoutMusic.replace(/[♪♫♬♩\s.,!?…\-–—_~*]+/g, '').length === 0) return 'music';
  return null;
}

/**
 * Create a Gemini Live API session that can be pre-connected before Twilio
 * answers, then attached to a Twilio Media Stream WebSocket via `attachTwilio(ws)`.
 */
export function createGeminiSession({
  callRecord,
  apiKey,
  model,
  voice,
  thinkingBudget = Number(process.env.GEMINI_THINKING_BUDGET ?? -1),
  speakFirstDelayMs = 500,
  onHangupRequested,
  onUpdate,
  onFinished,
  createWebSocket = (url) => new WebSocket(url),
}) {
  let twilioWs = null;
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

  // 100ms audio batching (5 x 20ms Twilio frames) + pre-ready buffering (capped at 4s = 200 frames)
  const BATCH_FRAMES = 5;
  const MAX_PENDING_FRAMES = 200;
  let pcmBatch = [];
  let pendingPcmFrames = [];
  let speakFirstTimer = null;
  let speakFirstTriggered = false;
  let sawAnyTurnActivity = false;

  // Track streaming transcript buffers per turn
  let currentSpeaker = null;
  let currentText = '';
  let currentOtherSpeakerName = null;

  const stats = (callRecord.stats = callRecord.stats || {
    mediaFramesIn: 0,
    audioBatchesSent: 0,
    serverContentCount: 0,
    inputTranscriptionCount: 0,
    lastMediaAt: null,
    lastAudioSentAt: null,
    lastServerContentAt: null,
    lastInputTranscriptionAt: null,
  });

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
      const nonSpeechType = currentSpeaker === 'them' ? classifyNonSpeech(text) : null;
      if (nonSpeechType === 'silence') {
        // Ignore pure silence/noise/punctuation-only turns so they don't appear as hold music
      } else if (nonSpeechType === 'music') {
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
        notifyUpdate();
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
        notifyUpdate();
      }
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
    if (twilioWs && twilioWs.readyState === WebSocket.OPEN) {
      twilioWs.send(JSON.stringify(obj));
    }
  };

  const sendToGemini = (obj) => {
    if (geminiWs && geminiWs.readyState === WebSocket.OPEN) {
      geminiWs.send(JSON.stringify(obj));
    }
  };

  const sendPcmBatch = (frames) => {
    if (!frames.length) return;
    const combined = Buffer.concat(frames);
    stats.audioBatchesSent++;
    stats.lastAudioSentAt = new Date().toISOString();
    sendToGemini({
      realtimeInput: {
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: combined.toString('base64'),
        },
      },
    });
  };

  const flushPendingAudio = () => {
    if (!geminiReady || pendingPcmFrames.length === 0) return;
    while (pendingPcmFrames.length >= BATCH_FRAMES) {
      sendPcmBatch(pendingPcmFrames.splice(0, BATCH_FRAMES));
    }
    if (pendingPcmFrames.length > 0) {
      sendPcmBatch(pendingPcmFrames.splice(0, pendingPcmFrames.length));
    }
  };

  const cancelSpeakFirst = () => {
    if (speakFirstTimer) {
      clearTimeout(speakFirstTimer);
      speakFirstTimer = null;
    }
  };

  const maybeScheduleSpeakFirst = () => {
    if (closed || speakFirstTriggered || sawAnyTurnActivity || speakFirstTimer) return;
    if (!geminiReady || !streamSid) return;
    const trigger = () => {
      speakFirstTimer = null;
      if (closed || speakFirstTriggered || sawAnyTurnActivity || !geminiReady || !streamSid) return;
      speakFirstTriggered = true;
      sendToGemini({
        clientContent: {
          turns: [
            {
              role: 'user',
              parts: [
                {
                  text: 'The call just connected. Greet the person briefly and state why you are calling.',
                },
              ],
            },
          ],
          turnComplete: true,
        },
      });
    };
    if (speakFirstDelayMs <= 0) {
      trigger();
    } else {
      speakFirstTimer = setTimeout(trigger, speakFirstDelayMs);
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    cancelSpeakFirst();
    pcmBatch = [];
    pendingPcmFrames = [];
    flushTurn();
    callRecord.endedAt = new Date().toISOString();
    if (geminiWs && (geminiWs.readyState === WebSocket.OPEN || geminiWs.readyState === WebSocket.CONNECTING)) {
      geminiWs.close();
    }
    if (onFinished) onFinished(callRecord);
  };

  function connectGemini(isResume = false) {
    if (closed) return;
    geminiReady = false;
    const ws = createWebSocket(wsUrl);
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
            ...(Number.isFinite(thinkingBudget) ? { thinkingConfig: { thinkingBudget } } : {}),
          },
          realtimeInputConfig: {
            automaticActivityDetection: {
              disabled: false,
              prefixPaddingMs: 200,
              silenceDurationMs: 450,
              endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
              startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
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
        flushPendingAudio();
        maybeScheduleSpeakFirst();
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
        stats.serverContentCount++;
        stats.lastServerContentAt = new Date().toISOString();
        if (sc.inputTranscription?.text || sc.outputTranscription?.text || sc.modelTurn?.parts?.length) {
          sawAnyTurnActivity = true;
          cancelSpeakFirst();
        }
        if (sc.interrupted) {
          // User/rep interrupted the AI — immediately clear Twilio's outbound audio queue
          if (streamSid) {
            sendToTwilio({ event: 'clear', streamSid });
          }
          flushTurn();
        }

        if (sc.inputTranscription?.text) {
          stats.inputTranscriptionCount++;
          stats.lastInputTranscriptionAt = stats.lastServerContentAt;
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
      geminiReady = false;
      // Attempt transparent session resumption if Twilio is still live and we didn't ask to hang up
      if (
        !closed &&
        !hangupPending &&
        (!twilioWs || twilioWs.readyState === WebSocket.OPEN) &&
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

  const attachTwilio = (ws) => {
    twilioWs = ws;

    // Handle incoming Twilio Media Stream events
    ws.on('message', (raw) => {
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
        maybeScheduleSpeakFirst();
      } else if (msg.event === 'media') {
        stats.mediaFramesIn++;
        stats.lastMediaAt = new Date().toISOString();
        const pcm16kB64 = twilioMulaw8kToGeminiPcm16k(msg.media?.payload || '');
        if (!pcm16kB64) return;
        const pcmBuf = Buffer.from(pcm16kB64, 'base64');
        if (!geminiReady) {
          if (pendingPcmFrames.length >= MAX_PENDING_FRAMES) {
            pendingPcmFrames.shift();
          }
          pendingPcmFrames.push(pcmBuf);
          return;
        }
        pcmBatch.push(pcmBuf);
        if (pcmBatch.length >= BATCH_FRAMES) {
          sendPcmBatch(pcmBatch.splice(0, BATCH_FRAMES));
        }
      } else if (msg.event === 'stop') {
        if (pcmBatch.length > 0 && geminiReady) {
          sendPcmBatch(pcmBatch.splice(0, pcmBatch.length));
        }
        console.log(`[CALL ${callRecord.callId}] Twilio stream stopped`);
        cleanup();
      }
    });

    ws.on('close', () => {
      cleanup();
    });

    ws.on('error', (err) => {
      console.error(`[CALL ${callRecord.callId}] Twilio WS error:`, err.message);
      callRecord.errors.push({ time: new Date().toISOString(), source: 'twilio', message: err.message });
    });
  };

  return {
    attachTwilio,
    close: cleanup,
    isReady: () => geminiReady,
  };
}

/**
 * Bridge an active Twilio Media Stream WebSocket to a Gemini Live API session.
 */
export function attachGeminiBridge({ twilioWs, ...rest }) {
  const session = createGeminiSession(rest);
  session.attachTwilio(twilioWs);
  return session;
}
