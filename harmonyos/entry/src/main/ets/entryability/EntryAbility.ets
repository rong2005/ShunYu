import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN = 0x0001;
const TAG = 'LanDropAbility';

export default class EntryAbility extends UIAbility {
  private captureSharedWant(want: Want): void {
    if (want.uri && want.uri.length > 0) {
      AppStorage.setOrCreate<string>('pendingShareUri', want.uri);
    }
    if (want.parameters) {
      const textVal = want.parameters['ability.params.text'] as string | undefined;
      if (textVal && textVal.trim().length > 0) {
        AppStorage.setOrCreate<string>('pendingShareText', textVal.trim());
      }
    }
  }

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onCreate');
    this.captureSharedWant(want);
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onNewWant');
    this.captureSharedWant(want);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onWindowStageCreate');
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(DOMAIN, TAG, 'Failed to load content: %{public}s', JSON.stringify(err));
      }
    });
  }

  onDestroy(): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onDestroy');
  }
}
