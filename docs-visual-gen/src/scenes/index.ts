import type { ComponentType } from 'react';
import { FanOut } from './fan-out';
import { LogoSheet } from './logo-sheet';
import type { SceneProps } from './manifest';
import { NetworkAnatomy } from './network-anatomy';
import { OgDocs } from './og-docs';
import { OgSite } from './og-site';
import { RequestFlow } from './request-flow';
import { RetryTimelineScene } from './retry-timeline';

export const sceneComponents: Record<string, ComponentType<SceneProps>> = {
  'network-anatomy': NetworkAnatomy,
  'request-flow': RequestFlow,
  'fan-out': FanOut,
  'logo-sheet': LogoSheet,
  'og-site': OgSite,
  'og-docs': OgDocs,
  'retry-timeline': RetryTimelineScene,
};
