import { ICON_180_B64 } from '$lib/game-icon-data';

export const GET = async () => {
  return new Response(Buffer.from(ICON_180_B64, 'base64'), {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=0, must-revalidate'
    }
  });
};
