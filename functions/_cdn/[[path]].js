// Cloudflare Pages Function: https://easternethiopiandigitalbroker.com/_cdn/...  (also https://<project>.pages.dev/_cdn/...; the Cache API works on custom domains and *.pages.dev, unlike *.workers.dev)
import { handle } from '../_lib/core.js';
export const onRequest = (context) => handle(context.request, context.env, context);
