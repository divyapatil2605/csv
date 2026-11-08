import { useState, useEffect, useRef } from 'react';

export function useDidCommSocket(did, mediatorUrl, signerWallet) {
  const [messages, setMessages] = useState([]);
  const ws = useRef(null);

  useEffect(() => {
    if (!did || !mediatorUrl) return;

    const socketUrl = mediatorUrl.replace(/^http/, 'ws');
    ws.current = new WebSocket(socketUrl);

    ws.current.onopen = () => {
      console.log(`[Holder] WebSocket connected. Requesting auth challenge for DID: ${did}`);
      ws.current.send(JSON.stringify({ type: 'request_challenge', did }));
    };

    ws.current.onmessage = async (event) => {
      try {
        const payload = JSON.parse(event.data);

        // Challenge Handshake response
        if (payload.type === 'challenge' || payload.type === 'challenge_required') {
          if (signerWallet && signerWallet.signMessage) {
            console.log(`[Holder] Signing challenge nonce: ${payload.nonce}`);
            const signature = await signerWallet.signMessage(payload.nonce);
            ws.current.send(JSON.stringify({
              type: 'subscribe',
              did,
              nonce: payload.nonce,
              signature
            }));
          } else {
            console.warn('[Holder] Signer wallet not available to answer challenge.');
          }
          return;
        }

        if (payload.type === 'subscription_confirmed') {
          console.log(`[Holder] ✅ WebSocket successfully authenticated for DID: ${did}`);
          return;
        }

        // Incoming messages array
        if (Array.isArray(payload) && payload.length > 0) {
          console.log("[Holder] Received messages via WebSocket:", payload);
          setMessages(prev => [...prev, ...payload]);
        }
      } catch (err) {
        console.error('[Holder] WebSocket parse error:', err);
      }
    };

    ws.current.onclose = () => console.log('[Holder] WebSocket disconnected.');
    ws.current.onerror = (err) => console.error('[Holder] WebSocket error:', err);

    return () => {
      if (ws.current) ws.current.close();
    };
  }, [did, mediatorUrl, signerWallet]);

  return { messages, setMessages };
}
