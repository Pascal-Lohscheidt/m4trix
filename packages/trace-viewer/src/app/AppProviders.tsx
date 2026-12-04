import type { ReactNode } from 'react';
import { CustomProfilesProvider } from './state/custom-profiles-context';
import { FilterGroupsProvider } from './state/filter-groups-context';
import { MapperProviderProvider } from './state/mapper-provider-context';
import { ThemeProvider } from './state/theme-context';
import { ViewerSettingsProvider } from './state/viewer-settings-context';

export function AppProviders({ children }: { children: ReactNode }): ReactNode {
  return (
    <ThemeProvider>
      <CustomProfilesProvider>
        <ViewerSettingsProvider>
          <MapperProviderProvider>
            <FilterGroupsProvider>{children}</FilterGroupsProvider>
          </MapperProviderProvider>
        </ViewerSettingsProvider>
      </CustomProfilesProvider>
    </ThemeProvider>
  );
}
