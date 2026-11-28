import { initSecurePersistence } from './services/secure-persistence';
import { uploadEncryptionKey } from './services/credential-vault';
import { CONFIG } from './config';
import { KeyHandler } from './navigation/key-handler';
import { PlaylistService } from './services/playlist-service';
import {
  onCatalogLoadProgress,
  preloadAccountCatalog,
  refreshAccountCatalog,
  type CatalogPreloadOutcome,
} from './services/xtream-catalog';
import { isXtreamRequestCancelled } from './services/xtream-client';
import { forgetXtreamAccounts, removedXtreamAccountIds } from './services/account-removal';
import { EpgService } from './services/epg-service';
import { ChannelHealthService } from './services/channel-health';
import { StorageService } from './services/storage-service';
import {
  clearAllCachedData,
  clearCachedCatalog,
  clearCachedPlaylist,
  flushCacheWrites,
} from './services/idb-cache';
import { SetupClient } from './services/setup-client';
import { SearchIndexPrewarmer } from './services/search-index-store';
import { CATALOG_STORE, EPG_STORE } from './services/idb-schema';
import type { SearchPrewarmSource } from './workers/tasks';
import { serviceBase, setServicePort } from './services/service-http';
import { isLunaAvailable, lunaRequest, type LunaRequestHandle } from './services/luna';
import { ChannelList } from './components/channel-list';
import { Player } from './components/player';
import { LivePreview } from './components/live-preview';
import { EpgGrid } from './components/epg-grid';
import { Settings, type SaveAction } from './components/settings';
import { Sidebar } from './components/sidebar';
import { PlayerMenu } from './components/player-menu';
import { TabBar, type Section, sectionForView } from './components/tab-bar';
import { Movies } from './components/movies';
import { Series } from './components/series';
import { Search } from './components/search';
import {
  HomeView, liveHomeSources, type HomeModel, type HomeRow, type HomeTitle,
} from './components/home';
import { SatelliteView } from './components/satellite';
import { SatelliteTools, type SatelliteTool } from './components/satellite-tools';
import { SatelliteScanSession } from './services/satellite-scan-session';
import { KeepAwake } from './services/keep-awake';
import { SearchHistoryDropdown } from './components/search-history-dropdown';
import { showToast } from './components/toast';
import { showNumberEntry, hideNumberEntry } from './components/number-entry';
import { ReminderService } from './services/reminder-service';
import { routeLaunchParams, type LaunchVia } from './services/launch-intent';
import { startVoiceSearch, type VoiceOutcome, type VoiceSession } from './services/voice-input';
import { ReminderPrompt } from './components/reminder-prompt';
import { ReminderManager } from './components/reminder-manager';
import { RecordingController } from './components/recording-controller';
import { RECORDINGS_ACCOUNT, RecordingsView } from './components/recordings-view';
import { ParentalControls } from './components/parental-controls';
import { ParentalPinPrompt } from './components/parental-pin-prompt';
import { LoadProgressPanel } from './components/load-progress-panel';
import {
  channelLoadFraction,
  fractionOf,
  LoadProgressTracker,
  type LoadPart,
} from './utils/load-progress';
import {
  liveParentalRequest,
  ParentalControlService,
  vodParentalRequest,
} from './services/parental-control';
import { setDisplayTz } from './utils/time';
import { initTheme, applyTheme, applyOverlayStyle, applyTextSize } from './services/theme-service';
import { applyAnimationMode } from './services/motion-service';
import { startWeather } from './services/weather-service';
import { setStatusWeather } from './components/status-clock';
import { channelKey } from './utils/channel';
import { isSourceEnabled } from './utils/playlist';
import { truncate } from './utils/text';
import { $, show, hide } from './utils/dom';
import { createLogger, installGlobalErrorHandlers, logEnvironment } from './utils/logger';
import { FocusRing } from './navigation/focus-ring';
import { Focus, type FocusScope } from './navigation/focus-scope';
import type {
  Action,
  NumberEvent,
  CatchupInfo,
  Channel,
  ChannelScope,
  EpgSource,
  PlaylistEntry,
  ResumeEntry,
} from './types';
import { getLocale, initLocale, loadLocale, resolveLocale, setLocale, t, tp } from './i18n';
import {
  installPerfTraceApi,
  perfEnd,
  perfEndNextFrame,
  perfMark,
  perfMarkNextFrame,
  perfStart,
} from './utils/perf-trace';

const log = createLogger('App');
const SATELLITE_WARM_DELAY_MS = 8000;

type ViewName = 'home' | 'channels' | 'player' | 'epg' | 'settings' | 'parental-controls' | 'reminders'
  | 'loading' | 'movies' | 'series' | 'search' | 'recordings' | 'satellite' | 'satellite-tools';

class App {
  private views!: Record<ViewName, HTMLElement>;
  private viewStack: ViewName[] = ['channels'];
  private backPressTime = 0;
  private viewBeforeSearch: ViewName | null = null;
  // Catalog views a search result deep-linked into a detail; restored on the
  // way back to the view Search opened over.
  private readonly searchDetailViews = new Set<'movies' | 'series'>();
  private channelList!: ChannelList;
  private player!: Player;
  private livePreview!: LivePreview;
  private epgGrid!: EpgGrid;
  private settings!: Settings;
  private parentalControls!: ParentalControls;
  private parentalPinPrompt = new ParentalPinPrompt();
  private sidebar!: Sidebar;
  private menu!: PlayerMenu;
  private recording!: RecordingController;
  private recordings!: RecordingsView;
  private reminderPrompt = new ReminderPrompt();
  private reminderManager!: ReminderManager;
  private reminderManagerOrigin: 'settings' | 'epg' | 'home' = 'settings';
  private tabBar!: TabBar;
  private search!: Search;
  private historyDropdown!: SearchHistoryDropdown;
  private movies!: Movies;
  private series!: Series;
  private home!: HomeView;
  private satellite!: SatelliteView;
  private satelliteTools!: SatelliteTools;
  // Live playback started from Home returns there on Back.
  private returnHome = false;
  private lastSearchQuery = '';
  // Set before the session starts: an engine may answer before it returns.
  private voiceListening = false;
  private voiceSession: VoiceSession | null = null;
  private enterChannelsAfterUploadSync = false;
  private remindersInitialized = false;
  private bundledServiceStarting = false;
  private serviceEventsSubscription: LunaRequestHandle | null = null;
  private deviceSetupSync = Promise.resolve();
  private playlistRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private playlistRefreshIntervalMs: number | null | undefined;
  private playlistRefreshPromise: Promise<void> | null = null;
  // The load confirmation toast owns the screen until loadData() settles.
  private loadingData = false;
  private readonly loadProgress = new LoadProgressTracker();
  private loadPanel!: LoadProgressPanel;
  private loadPanelTimer: ReturnType<typeof setTimeout> | null = null;
  // The user sent the current load to the background; it stays out of sight.
  private loadPanelDismissed = false;
  private dataLoadRevision = 0;
  private epgRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private epgRefreshIntervalMs: number | null | undefined;
  private epgChannelReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly searchPrewarm = new SearchIndexPrewarmer(() => this.searchPrewarmSources());

  async init(): Promise<void> {
    const done = log.time('init');
    installPerfTraceApi();
    perfMark('boot.appInit');
    log.info('Initializing app');
    const persistence = perfStart();
    await initSecurePersistence();
    perfEnd('boot.persistence', persistence);
    const storage = perfStart();
    await StorageService.init();
    perfEnd('boot.storage', storage);
    const uiInit = perfStart();
    ParentalControlService.reload();
    StorageService.setPlaylistsReplacedHandler((previous, next) => {
      ParentalControlService.reviewChangedSources(previous, next);
      const removed = removedXtreamAccountIds(previous, next);
      if (removed.length) this.forgetRemovedAccounts(removed);
    });
    ParentalControlService.setChallengeHandler(request =>
      this.parentalPinPrompt.showChallenge(request));
    StorageService.setWriteFailureHandler(() => showToast(t('app.saveFailed')));
    this.searchPrewarm.watchSourceWrites();
    // Loads the language's catalog script first (English is bundled).
    await initLocale(StorageService.getLocalePreference());
    applyAnimationMode(StorageService.getAnimationMode());
    const initialLoadingText = $('#loading-text');
    if (initialLoadingText) initialLoadingText.textContent = t('common.loading');
    initTheme();
    this.views = {
      home: $('#view-home')!,
      channels: $('#view-channels')!,
      player: $('#view-player')!,
      epg: $('#view-epg')!,
      settings: $('#view-settings')!,
      'parental-controls': $('#view-parental-controls')!,
      reminders: $('#view-reminders')!,
      movies: $('#view-movies')!,
      series: $('#view-series')!,
      search: $('#view-search')!,
      recordings: $('#view-recordings')!,
      satellite: $('#view-satellite')!,
      'satellite-tools': $('#view-satellite-tools')!,
      loading: $('#view-loading')!,
    };

    this.channelList = new ChannelList(
      $('#channel-browser')!,
      {
        onChannelSelect: (idx, catchup, scope, mode) =>
          this.livePreview.selectChannel(idx, catchup, scope, mode),
        onChannelsChanged: () => {
          this.player.syncCurrentIndex();
          this.scheduleEpgReload();
        },
        onEpgMappingChanged: () => this.scheduleEpgReload(),
        onEpgOffsetChanged: () => {
          void this.search.refreshPrograms();
        },
        onEnterPreview: () => this.livePreview?.focusControls() ?? false,
        authorizeEdit: proceed =>
          this.authorizeLiveEditing(t('settings.editChannelList'), proceed),
        onListFocus: () => this.livePreview?.leaveControls(false),
        getPreviewHintState: () => this.livePreview?.hintState() ?? 'off',
        onEnterManagement: () => this.livePreview?.close(),
      },
    );
    this.player = new Player(this.views.player, () => {
      if (this.returnHome) {
        this.showHome();
        return;
      }
      this.channelList.render();
      this.showView('channels', false, true);
    }, (idx, catchupStart) => {
      this.channelList.setPlaying(idx, catchupStart);
      if (this.livePreview?.isShowing) this.channelList.render(false);
    },
    () => !this.sidebar.visible && !this.menu.visible,
    () => {
      this.sidebar.refresh();
    }, () => {
      this.livePreview?.refresh();
      this.menu.refresh();
    },
    () => this.livePreview?.canResumePlayback() ?? true,
    (channel, action, preview, ask = true) => {
      const request = liveParentalRequest(channel, preview ? 'preview' : 'play');
      if (!ask && !ParentalControlService.decision(request).allowed) return false;
      return ParentalControlService.authorize(request, () => {
        if (!preview && !this.isCurrentView('player')) this.showView('player');
        action();
      });
    },
    (item, action) => ParentalControlService.authorize(
      vodParentalRequest(item, item.resumeSecs > 0 ? 'resume' : 'play'),
      () => {
        if (!this.isCurrentView('player')) this.showView('player');
        action();
      },
    ));
    this.epgGrid = new EpgGrid(
      this.views.epg,
      (idx, catchup, scope) => this.playChannel(idx, catchup, scope),
      (dir) => this.leaveEdge(dir),
      () => this.openReminderManager('epg'),
    );
    this.reminderManager = new ReminderManager(this.views.reminders, () => {
      if (this.reminderManagerOrigin === 'home') {
        this.showHome();
      } else if (this.reminderManagerOrigin === 'epg') {
        this.showView('epg');
        this.epgGrid.focusReminderEntry();
      } else {
        this.showView('settings');
        this.settings.focusReminderEntry();
      }
    });
    this.settings = new Settings(
      this.views.settings,
      (action) => this.onSettingsSaved(action),
      () => this.player.syncCurrentIndex(),
      () => this.openReminderManager('settings'),
      () => this.openParentalControls(),
      (name, proceed) => this.authorizeLiveEditing(name, proceed),
      (id, proceed, turnOff) => this.authorizeSourceRemoval(id, proceed, turnOff),
      id => this.loadXtreamAccount(id),
      tool => this.openSatelliteTool(tool),
    );
    this.parentalControls = new ParentalControls(
      this.views['parental-controls'],
      () => this.leaveParentalControls(),
      done => this.parentalPinPrompt.showChange(done),
      done => this.parentalPinPrompt.showCreate(done),
    );

    this.player.init($('#video-player') as HTMLVideoElement);
    this.livePreview = new LivePreview($('#live-preview')!, {
      channelView: this.views.channels,
      player: this.player,
      channelList: this.channelList,
      getCurrentView: () => this.viewStack[this.viewStack.length - 1],
      showChannels: preserveFocus => this.showView('channels', preserveFocus),
      showPlayer: () => this.showView('player'),
      playFullscreen: (index, catchup, scope) => this.playChannel(index, catchup, scope),
      blurTabBar: () => this.tabBar.blur(),
      expansionBlocked: () => this.reminderPrompt.visible,
      isFavorite: channel => StorageService.getFavorites().includes(channelKey(channel)),
      toggleFavorite: channel => this.toggleChannelFavorite(channel),
    });
    window.addEventListener('resize', () => this.livePreview.refreshLayout());
    ParentalControlService.subscribe(concealmentChanged =>
      this.onParentalLocksChanged(concealmentChanged));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.parentalPinPrompt.dismiss();
        // Whoever comes back must not find the manager open without a PIN.
        if (this.isCurrentView('parental-controls')) this.leaveParentalControls();
        ParentalControlService.lock('backgrounded');
        this.livePreview.suspend();
      } else {
        this.livePreview.refresh();
        this.livePreview.refreshLayout();
      }
    });

    this.sidebar = new Sidebar(
      this.views.player,
      () => this.player.getCurrentIndex(),
      (idx, catchup, scope) => this.playChannel(idx, catchup, scope),
      () => this.player.getCurrentCatchupStart(),
    );
    this.player.setMenuOpener(() => {
      this.sidebar.hide();
      this.menu.show();
    }, () => this.menu.visible);
    this.menu = new PlayerMenu(
      this.views.player,
      () => this.player.getCurrentChannel(),
      (action) => this.onMenuAction(action),
      () => this.player.getAudioTracks(),
      (index) => this.player.selectAudioTrack(index),
      () => this.player.getSubtitleTracks(),
      (index) => this.player.selectSubtitleTrack(index),
      () => this.player.subtitleOffsetState(),
      () => this.player.openSubtitleOffset(),
      () => this.player.getPlaybackRateState(),
      (rate) => this.player.setPlaybackRate(rate),
      () => this.player.subtitleSearchAvailable(),
      () => this.player.openSubtitleSearch(),
      () => this.player.getQualityState(),
      index => this.player.selectQuality(index),
      () => ({ available: this.recording.canRecord(), active: this.recording.recording }),
    );
    this.recording = new RecordingController(this.views.player, {
      target: () => this.player.recordingTarget(),
      onRecordingsChanged: () => { void this.recordings.refresh(); },
      onStateChanged: () => this.menu.refresh(),
    });
    this.player.setLeaveGuard(
      (next, proceed) => this.recording.guard(next, proceed),
      () => this.recording.stopAndSave(),
    );
    this.recordings = new RecordingsView(this.views.recordings, {
      onRevealTabBar: (dir) => this.leaveEdge(dir),
      onBack: () => this.goLive(),
      onCountChanged: (count) => this.tabBar?.setRecordings(count > 0),
      onPlay: (entry, resumeSecs) => {
        this.player.playVod({
          url: entry.url,
          title: entry.programTitle || entry.channelName,
          poster: entry.logo,
          accountId: RECORDINGS_ACCOUNT,
          itemId: entry.id,
          kind: 'vod',
          subtitles: [],
          resumeSecs,
          onBack: () => {
            this.showView('recordings');
            void this.recordings.open();
          },
        });
      },
    });
    this.menu.setOnHide(() => this.player.panelClosed());

    this.movies = new Movies(this.views.movies, {
      onRevealTabBar: (dir) => this.leaveEdge(dir),
      onBack: () => this.goLive(),
      onPlayVod: (req) => {
        this.player.playVod({
          ...req,
          onBack: () => {
            this.showView('movies');
            this.movies.refreshPlaybackState();
          },
        });
      },
    });
    this.series = new Series(this.views.series, {
      onRevealTabBar: (dir) => this.leaveEdge(dir),
      onBack: () => this.goLive(),
      onPlayVod: (req) => {
        this.player.playVod({
          ...req,
          onBack: () => {
            this.showView('series');
            this.series.refreshPlaybackState();
          },
        });
      },
    });
    this.search = new Search(this.views.search, {
      onRevealTabBar: (dir) => this.leaveEdge(dir),
      onReleaseTabBar: () => this.tabBar.blur(),
      // Step back out to the search box, which a second Back closes.
      onBack: () => {
        if (this.tabBar.searchOpen) this.tabBar.focus();
        else this.goLive();
      },
      onPlayChannel: (idx, catchup) => { this.tabBar.blur(); this.playChannel(idx, catchup); },
      onOpenSatelliteChannel: (serviceKey) => this.openSatelliteChannel(serviceKey),
      playingIndex: () => this.channelList.livePlayingIndex,
      onOpenMovie: (account, vod) => {
        this.tabBar.blur();
        this.searchDetailViews.add('movies');
        this.showView('movies');
        this.movies.openItem(account, vod, () => this.showView('search'))
          .catch((err) => log.error(
            'Open movie failed',
            'event=xtream.view.open.failed',
            'operation=movie_detail',
            err,
          ));
      },
      onOpenSeries: (account, series) => {
        this.tabBar.blur();
        this.searchDetailViews.add('series');
        this.showView('series');
        this.series.openItem(account, series, () => this.showView('search'))
          .catch((err) => log.error(
            'Open series failed',
            'event=xtream.view.open.failed',
            'operation=series_detail',
            err,
          ));
      },
    });
    this.home = new HomeView(this.views.home, {
      sources: liveHomeSources(
        () => this.activeXtreamAccount(),
        () => this.channelList.livePlayingIndex,
      ),
      onRevealTabBar: (dir) => this.leaveEdge(dir),
      onBack: () => this.backToExit(),
      onPlayChannel: (index) => {
        this.playChannel(index);
        this.returnHome = true;
      },
      onOpenGuide: (index) => this.openEpg(index >= 0 ? index : undefined),
      onOpenResume: (entry) => this.openHomeResume(entry),
      onOpenTitle: (title) => this.openHomeTitle(title),
      onSeeAll: (row, model) => this.openHomeSeeAll(row, model),
    });
    this.satellite = new SatelliteView(this.views.satellite, {
      onRevealTabBar: (dir) => this.leaveEdge(dir),
      onBack: () => this.showHome(),
      onFullscreenChange: (fullscreen) => this.tabBar.setShown(!fullscreen),
    });
    this.satelliteTools = new SatelliteTools(this.views['satellite-tools'], {
      onRevealTabBar: (dir) => this.leaveEdge(dir),
      onBack: () => {
        this.settings.render();
        this.showView('settings');
      },
      onChannelsChanged: () => this.satellite.invalidate(),
      onOrderChanged: () => this.satellite.reorder(),
    });
    // A scan runs in the background: Satellite (which needs the tuner) waits
    // for it, and its lineup is read again once it saved.
    let scanPhase = SatelliteScanSession.state.phase;
    SatelliteScanSession.subscribe(() => {
      const phase = SatelliteScanSession.state.phase;
      this.tabBar.setSectionDisabled('satellite', SatelliteScanSession.busy);
      // A scan runs with no remote input; the screensaver would end it.
      if (SatelliteScanSession.busy) KeepAwake.hold('satellite-scan');
      else KeepAwake.release('satellite-scan');
      if (phase !== scanPhase && phase === 'done') this.satellite.invalidate();
      scanPhase = phase;
    });
    // Satellite's lineup is refreshed in the background once the app settles.
    setTimeout(() => this.satellite.warm(), SATELLITE_WARM_DELAY_MS);
    this.historyDropdown = new SearchHistoryDropdown({
      onPick: (query) => {
        this.tabBar.setSearchQuery(query);
        this.tabBar.blur();
        this.handleSearchQuery(query);
        this.search.focusFirstResult();
      },
      onCleared: () => this.tabBar.focus(),
      onReturnToInput: () => this.tabBar.focus(),
      onDismiss: () => this.tabBar.closeSearch(),
    });
    this.tabBar = new TabBar({
      onEnter: (section, via) => this.enterSection(section, via),
      onSearchQuery: (query) => this.handleSearchQuery(query),
      onSearchLeave: () => {
        if (this.lastSearchQuery.trim()) {
          this.search.focusFirstResult();
          return true;
        }
        return this.openHistoryDropdown() && this.historyDropdown.focusFirst();
      },
      onSearchClose: () => this.handleSearchClose(),
      onVoiceSearch: () => this.toggleVoiceSearch(),
      onVoiceFocusLost: () => this.cancelVoiceSearch(),
      onSelectAccount: (id) => this.selectXtreamAccount(id),
      onAccountMenuOpen: () => this.historyDropdown.close('account-menu'),
      onAccountMenuClose: (reason, hit) => {
        // A click into the content dismissed the menu; that click's select
        // must reach the content, so don't pull focus back into the box.
        if (reason === 'outside' || !this.tabBar.searchOpen || !this.tabBar.shown) {
          this.historyDropdown.close('view-change');
          return;
        }
        this.tabBar.focus();
        // The scrim's own click handler dismisses search next.
        if (hit && this.historyDropdown.dismissedBy(hit)) return;
        // So does a tab's or the magnifier's: the switcher's capture-phase
        // listener closes the menu before the bar's handler acts on it.
        if (hit?.closest('.tab-bar-item')) return;
        if (!this.lastSearchQuery.trim()) this.openHistoryDropdown();
      },
      onLockNow: () => ParentalControlService.lock('lock-now'),
      onDisabledSection: (section) => {
        if (section === 'satellite') showToast(t('satellite.scanInProgress'));
      },
    });
    this.tabBar.init();
    startWeather(setStatusWeather);

    KeyHandler.init();
    KeyHandler.setHandler((action, event) => {
      this.handleKey(action, event);
      // Any key ends a pointer entry's wait, even one that acted elsewhere.
      FocusRing.reveal('key', action);
      FocusRing.sync();
      Focus.input();
    });
    this.loadPanel = new LoadProgressPanel(() => this.dismissLoadProgress());
    this.loadProgress.onChange(() => this.syncLoadPanel());
    this.initFocusScopes();
    FocusRing.install(() => {
      const owner = Focus.owner();
      return { root: owner?.root() ?? null, modal: !!owner?.modal, id: owner?.id };
    });
    KeyHandler.setChannelCount(() => PlaylistService.channels.length);

    this.initPlayerPointer();

    done();
    this.enterChannelsAfterUploadSync = StorageService.getPlaylists().length === 0;
    this.bindBundledServiceLifecycle();
    this.bindReminderLifecycle();
    // The Recordings tab shows once the service lists any; a drive plugged in
    // while away can add some.
    void this.recordings.refresh();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void this.recordings.refresh();
    });
    // Register a retail-safe callback immediately. If Developer Mode is
    // detected below, the same named activities are replaced with alerts.
    ReminderService.reschedulePending();
    perfEnd('boot.ui', uiInit);
    await this.loadData();
    // Cold launch from a "Watch now" alert: channels are loaded now, so tune.
    this.handleLaunchParams(this.coldLaunchParams(), 'launch');
    // A cold start onto the channels opens on the menu's first item, Live.
    // A load sent to the background already put the user there.
    if (!this.loadPanelDismissed && this.isCurrentView('channels')) this.tabBar.focus();
    // The first frame that shows the loaded channels with remote input released.
    perfMarkNextFrame('app.interactive');
    // Spawning the service process can synchronously stall Luna on a cold TV.
    // Keep LAN setup off the critical path so cached channels render first.
    const bundledServiceReady = this.startBundledService();
    void bundledServiceReady
      .then((started) => started ? this.finishBundledServiceInit() : undefined)
      .catch(err => log.error('Bundled service initialization failed:', err));
  }

  /**
   * Tie the bundled service's lifetime to the app's foreground state. The
   * service holds an open LAN HTTP port and a Luna keepAlive activity, so we
   * stop it when the app is backgrounded (visibility → hidden) so neither
   * the port nor the service process lingers across the rest of webOS. On
   * visibility → visible we restart it and resubscribe.
   *
   * visibilitychange is reliable on this firmware (verified empirically; the
   * Player module's suspend/resume listens to the same event).
   */
  private bindBundledServiceLifecycle(): void {
    let lastVisibility = document.visibilityState;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === lastVisibility) return;
      lastVisibility = document.visibilityState;
      if (document.visibilityState === 'hidden') {
        void this.flushUserData('background');
        log.info('App backgrounded — stopping bundled service');
        this.stopBundledService();
      } else if (document.visibilityState === 'visible') {
        if (this.bundledServiceStarting) {
          log.info('App foregrounded while bundled service start is pending');
          return;
        }
        log.info('App foregrounded — restarting bundled service');
        void this.startBundledService()
          .then((started) => started ? this.finishBundledServiceInit() : undefined)
          .catch(err => log.error('Bundled service restart failed:', err));
      }
    });
  }

  private async flushUserData(reason: 'background' | 'exit'): Promise<boolean> {
    try {
      await Promise.all([StorageService.flush(), flushCacheWrites()]);
      log.info(
        'User data flush completed',
        'event=persistence.user.flush.completed',
        'operation=flush',
        `reason=${reason}`,
      );
      return true;
    } catch (err) {
      log.error(
        'User data flush failed',
        'event=persistence.user.flush.failed',
        'operation=flush',
        `reason=${reason}`,
        err,
      );
      return false;
    }
  }

  private async exitApp(): Promise<void> {
    if (!await this.flushUserData('exit')) {
      this.backPressTime = 0;
      showToast(t('app.saveFailed'));
      return;
    }
    this.stopBundledService();
    window.close();
  }

  private cancelServiceEventsSubscription(): void {
    if (!this.serviceEventsSubscription) return;
    try {
      this.serviceEventsSubscription.cancel();
    } catch (e) {
      log.warn('serviceEvents cancellation threw:', e);
    }
    this.serviceEventsSubscription = null;
  }

  /**
   * Fire-and-forget Luna call to gracefully shut down the bundled service.
   * The service closes its HTTP listener, releases its keepAlive activity,
   * and lets the Node process exit so neither the port nor the process
   * persists in the background.
   */
  private stopBundledService(): void {
    this.cancelServiceEventsSubscription();
    if (!isLunaAvailable()) {
      setServicePort(null);
      return;
    }
    try {
      lunaRequest(`luna://${CONFIG.SERVICE_ID}`, {
        method: 'stop',
        parameters: {},
        onSuccess: (resp: unknown) => log.info('Bundled service stop onSuccess:', JSON.stringify(resp)),
        onFailure: (err: unknown) => log.warn('Bundled service stop onFailure:', JSON.stringify(err)),
      });
    } catch (e) {
      log.warn('stopBundledService threw:', e);
    }
    // Forget the runtime port — next start will set it again via setServicePort.
    setServicePort(null);
  }

  /**
   * Ask the webOS Luna service bus to start the bundled webOS JS service
   * (see bundled-service/). On non-webOS environments (desktop preview, e2e)
   * this is a no-op — the bundled service is only available on device.
   *
   * We log onSuccess/onFailure explicitly so device logs (ares-inspect or
   * ares-monitor-log) show what happened, instead of guessing from silence.
   */
  private async startBundledService(): Promise<boolean> {
    if (this.bundledServiceStarting) return false;
    this.bundledServiceStarting = true;
    if (!isLunaAvailable()) {
      this.bundledServiceStarting = false;
      log.debug('webOS Luna service bus not available — skipping bundled service start');
      return false;
    }
    log.info('Calling luna://' + CONFIG.SERVICE_ID + '/start ...');
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (started: boolean, why: string): void => {
        if (settled) return;
        settled = true;
        this.bundledServiceStarting = false;
        log.info('startBundledService settled:', why);
        resolve(started);
      };
      const timer = setTimeout(() => finish(false, 'timeout after 3s'), 3000);
      // NOTE: no trailing '/' on the URI — the Luna client appends '/' + method,
      // so a trailing slash here produces 'luna://.../service//start' (double
      // slash) which Luna treats as a missing method and returns onFailure.
      try {
        lunaRequest(`luna://${CONFIG.SERVICE_ID}`, {
          method: 'start',
          parameters: { encryptionKey: uploadEncryptionKey() },
          onSuccess: (resp: unknown) => {
            clearTimeout(timer);
            const lateSuccess = settled;
            if (document.visibilityState === 'hidden') {
              log.info('Bundled service started after app was hidden — stopping it');
              this.stopBundledService();
              finish(false, 'stopped after app hidden');
              return;
            }
            setServicePort(null);
            if (resp && typeof resp === 'object' && 'port' in resp) {
              const { port, localToken } = resp as { port?: unknown; localToken?: unknown };
              if (typeof port === 'number') setServicePort(port, localToken);
            }
            if (!serviceBase()) {
              finish(false, 'missing service access');
              return;
            }
            log.info('Bundled service start onSuccess');
            finish(true, 'onSuccess');
            if (lateSuccess) {
              void this.finishBundledServiceInit()
                .catch(err => log.error('Late bundled service initialization failed:', err));
            }
          },
          onFailure: (err: unknown) => {
            clearTimeout(timer);
            log.error('Bundled service start onFailure:', JSON.stringify(err));
            finish(false, 'onFailure');
          },
        });
      } catch (e) {
        clearTimeout(timer);
        log.error('Bundled service start threw:', e);
        finish(false, 'threw');
      }
    });
  }

  private async finishBundledServiceInit(): Promise<void> {
    if (document.visibilityState === 'hidden') return;
    this.subscribeToServiceEvents();
    if (!this.remindersInitialized) {
      const initialized = await this.queryDevMode();
      ReminderService.reschedulePending();
      this.remindersInitialized = initialized;
    }
    await this.queueDeviceSetupSync();
    void SetupClient.publishState();
    await this.settings.refreshSetupInfo();
    await this.settings.refreshUploads();
    await this.loadChannelsAfterFirstUpload();
  }

  private queueDeviceSetupSync(): Promise<void> {
    this.deviceSetupSync = this.deviceSetupSync
      .then(async () => {
        if (await SetupClient.applyPendingActions()) {
          await this.onSettingsSaved('reload');
        }
      })
      .catch(err => log.error('Device setup sync failed:', err));
    return this.deviceSetupSync;
  }

  private async loadChannelsAfterFirstUpload(): Promise<void> {
    if (this.enterChannelsAfterUploadSync &&
        StorageService.getPlaylists().length > 0) {
      this.enterChannelsAfterUploadSync = false;
      await this.loadData();
    }
  }

  /**
   * Ask the bundled service whether Developer Mode is on. In dev mode reminders
   * fire an interactive system alert instead of the passive toast + in-app
   * prompt. Guarded: with no Luna bus (desktop/e2e) dev-mode stays false and we
   * keep the retail in-app path.
   */
  private async queryDevMode(): Promise<boolean> {
    ReminderService.setDevMode(false);
    if (!isLunaAvailable()) {
      log.debug('Luna unavailable — dev-mode alert disabled, using in-app prompt');
      return false;
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (initialized: boolean): void => {
        if (!settled) {
          settled = true;
          resolve(initialized);
        }
      };
      const timer = setTimeout(() => finish(false), 3000);
      try {
        lunaRequest(`luna://${CONFIG.SERVICE_ID}`, {
          method: 'getDevMode',
          parameters: {},
          onSuccess: (resp: unknown) => {
            clearTimeout(timer);
            const lateSuccess = settled;
            if (document.visibilityState === 'hidden') {
              finish(false);
              return;
            }
            const dev = !!(resp && typeof resp === 'object' && (resp as { devmode?: unknown }).devmode);
            ReminderService.setDevMode(dev);
            log.info('getDevMode:', dev);
            finish(true);
            if (lateSuccess) {
              this.remindersInitialized = true;
              ReminderService.reschedulePending();
            }
          },
          onFailure: (err: unknown) => {
            clearTimeout(timer);
            log.warn('getDevMode onFailure:', JSON.stringify(err));
            finish(false);
          },
        });
      } catch (e) {
        clearTimeout(timer);
        log.warn('getDevMode threw:', e);
        finish(false);
      }
    });
  }

  /**
   * Subscribe to the bundled service's `serviceEvents` push channel. Upload
   * changes refresh the managed upload list; phone setup changes consume the
   * queued Playlist, Xtream, or EPG action and reload channel data. No polling.
   *
   * Subscription is best-effort: if Luna isn't available (desktop/e2e) or
   * the subscribe call fails, we silently fall back to the explicit
   * refresh calls that bundled-service initialization runs on open.
   */
  private subscribeToServiceEvents(): void {
    if (!isLunaAvailable()) {
      log.debug('Luna unavailable — service event subscription skipped');
      return;
    }
    this.cancelServiceEventsSubscription();
    log.info('Subscribing to luna://' + CONFIG.SERVICE_ID + '/serviceEvents ...');
    try {
      this.serviceEventsSubscription = lunaRequest(`luna://${CONFIG.SERVICE_ID}`, {
        method: 'serviceEvents',
        subscribe: true,
        parameters: {},
        onSuccess: (resp: unknown) => {
          log.info('serviceEvents push:', JSON.stringify(resp));
          if (resp && typeof resp === 'object' &&
              (resp as { subscribed?: unknown }).subscribed === true) return;
          if (resp && typeof resp === 'object' &&
              (resp as { event?: unknown }).event === 'setup-changed') {
            void this.queueDeviceSetupSync();
            return;
          }
          void this.settings.refreshUploads()
            .then(() => this.loadChannelsAfterFirstUpload())
            .catch(err => log.error('Upload event refresh failed:', err));
        },
        onFailure: (err: unknown) => {
          log.warn('serviceEvents subscription failed:', JSON.stringify(err));
        },
      });
    } catch (e) {
      log.warn('serviceEvents subscribe threw:', e);
    }
  }

  /**
   * Push the saved display-timezone mode + the EPG's source offset into the
   * time formatter. Display only; safe to re-run any time. Prefers the offset
   * from the freshly-loaded feed, persists it, and falls back to the last-known
   * value — so feed mode renders correctly before the EPG has reloaded. The
   * formatter degrades 'feed' to 'device' while the offset is still unknown.
   */
  private applyDisplayTz(): void {
    const offset = EpgService.tzOffsetMinutes ?? StorageService.getEpgTzOffset();
    if (EpgService.tzOffsetMinutes != null) StorageService.setEpgTzOffset(EpgService.tzOffsetMinutes);
    setDisplayTz(StorageService.getTzMode(), offset);
  }

  private epgSources(): EpgSource[] {
    if (!StorageService.getPlaylists().some(isSourceEnabled)) return [];
    const manual = StorageService.getManualEpgSources()
      .map(source => ({ ...source, kind: 'manual' as const }));
    const discovered = PlaylistService.epgSources;
    const sources: EpgSource[] = [...manual, ...discovered];
    const offsets = StorageService.getEpgOffsets();
    return sources.map(source => ({ ...source, offsetMinutes: offsets[source.url] ?? 0 }));
  }

  /**
   * The guide covers the eligible channels, so a visibility edit and a
   * mapping edit both have to re-derive it. Narrowing the selection is served
   * from the cache; only a selection that grew refetches.
   */
  private scheduleEpgReload(): void {
    if (this.epgChannelReloadTimer !== null) clearTimeout(this.epgChannelReloadTimer);
    this.epgChannelReloadTimer = setTimeout(() => {
      this.epgChannelReloadTimer = null;
      const sources = this.epgSources();
      if (!sources.length) return;
      void EpgService.load(
        sources,
        PlaylistService.getEpgEligibleChannels(),
        () => this.refreshEpgDependentViews(),
      )
        .then(() => {
          this.refreshEpgDependentViews();
        })
        .catch(err => log.error('EPG reload after a channel change failed:', err));
    }, CONFIG.EPG.CHANNEL_CHANGE_RELOAD_DELAY);
  }

  private stopEpgRefresh(): void {
    if (this.epgChannelReloadTimer !== null) {
      clearTimeout(this.epgChannelReloadTimer);
      this.epgChannelReloadTimer = null;
    }
    this.epgRefreshIntervalMs = undefined;
    if (this.epgRefreshTimer !== null) {
      clearTimeout(this.epgRefreshTimer);
      this.epgRefreshTimer = null;
    }
  }

  private scheduleEpgRefresh(force = false, delayOverride?: number): void {
    const intervalMs = StorageService.getEpgRefreshIntervalMs();
    const shouldRun = intervalMs !== null && this.epgSources().length > 0;
    if (!force
      && this.epgRefreshIntervalMs === intervalMs
      && ((shouldRun && this.epgRefreshTimer !== null)
        || (!shouldRun && this.epgRefreshTimer === null))) {
      return;
    }
    if (this.epgRefreshTimer !== null) {
      clearTimeout(this.epgRefreshTimer);
      this.epgRefreshTimer = null;
    }
    this.epgRefreshIntervalMs = intervalMs;
    if (!shouldRun || intervalMs === null) return;
    const delayMs = delayOverride ?? EpgService.getNextRefreshDelayMs(intervalMs);
    this.epgRefreshTimer = setTimeout(() => {
      this.epgRefreshTimer = null;
      EpgService.refresh(() => this.refreshEpgDependentViews())
        .then((complete) => {
          this.refreshEpgDependentViews();
          this.scheduleEpgRefresh(
            true,
            complete ? undefined : StorageService.getEpgRefreshIntervalMs() ?? undefined,
          );
        }, (err) => {
          log.error('EPG refresh failed:', err);
          this.scheduleEpgRefresh(true, StorageService.getEpgRefreshIntervalMs() ?? undefined);
        });
    }, delayMs);
  }

  private stopPlaylistRefresh(): void {
    if (this.playlistRefreshTimer !== null) {
      clearTimeout(this.playlistRefreshTimer);
      this.playlistRefreshTimer = null;
    }
    this.playlistRefreshIntervalMs = undefined;
  }

  private schedulePlaylistRefresh(force = false, delayOverride?: number): void {
    const intervalMs = StorageService.getPlaylistRefreshIntervalMs();
    const shouldRun = intervalMs !== null
      && StorageService.getPlaylists().some(isSourceEnabled);
    if (!force
      && this.playlistRefreshIntervalMs === intervalMs
      && ((shouldRun && this.playlistRefreshTimer !== null)
        || (!shouldRun && this.playlistRefreshTimer === null))) {
      return;
    }
    if (this.playlistRefreshTimer !== null) {
      clearTimeout(this.playlistRefreshTimer);
      this.playlistRefreshTimer = null;
    }
    this.playlistRefreshIntervalMs = intervalMs;
    if (!shouldRun || intervalMs === null) return;
    const delayMs = delayOverride ?? PlaylistService.getNextRefreshDelayMs(intervalMs);
    this.playlistRefreshTimer = setTimeout(() => {
      this.playlistRefreshTimer = null;
      void this.queuePlaylistRefresh();
    }, delayMs);
  }

  private queuePlaylistRefresh(): Promise<void> {
    if (this.playlistRefreshPromise) return this.playlistRefreshPromise;
    const onSettled = () => {
      if (this.playlistRefreshPromise !== task) return;
      this.playlistRefreshPromise = null;
      this.schedulePlaylistRefresh(
        true,
        StorageService.getPlaylistRefreshIntervalMs() ?? undefined,
      );
    };
    const task = this.refreshPlaylistInBackground()
      .then(() => {
        onSettled();
      }, (err) => {
        onSettled();
        throw err;
      });
    this.playlistRefreshPromise = task;
    return task;
  }

  private loadXtreamAccount(id: string): Promise<void> {
    const previous = this.playlistRefreshPromise;
    let progress = 0;
    const task = (async () => {
      if (previous) await previous.catch(() => undefined);
      const account = StorageService.getPlaylists().find(source => source.id === id);
      if (!account || account.source !== 'xtream' || !account.xtream || !isSourceEnabled(account)) {
        throw new Error('Account is unavailable');
      }
      this.stopPlaylistRefresh();
      this.stopEpgRefresh();
      this.dataLoadRevision++;
      progress = this.beginLoadProgress(['channels', 'movies', 'series'], true);
      await PlaylistService.refreshSource(id, update =>
        this.loadProgress.update(progress, 'channels', channelLoadFraction(update)));
      this.loadProgress.settle(progress, 'channels', true);
      await ChannelHealthService.initialize();
      this.player.syncCurrentIndex();
      this.channelList.render();
      this.sidebar.refresh();
      this.livePreview.refresh();
      const accounts = StorageService.getPlaylists()
        .filter(source => source.source === 'xtream' && source.xtream && isSourceEnabled(source));
      this.tabBar.setSections(accounts.length > 0);
      this.tabBar.setAccounts(accounts, this.activeXtreamAccount()?.id ?? '');
      await EpgService.updateSources(this.epgSources(), PlaylistService.getEpgEligibleChannels());
      const catalog = this.trackCatalogProgress(account.id, progress);
      const results = await Promise.all([
        EpgService.refresh(() => this.refreshEpgDependentViews(), true, id),
        refreshAccountCatalog(account, catalog.settle).then(
          (complete) => { catalog.finish(); return complete; },
          (err: unknown) => { catalog.finish(err); throw err; },
        ),
      ]);
      this.refreshEpgDependentViews();
      this.search.invalidateCatalog();
      this.movies.invalidateAccount(id);
      this.series.invalidateAccount(id);
      const active = this.activeXtreamAccount();
      if (this.isCurrentView('movies')) this.movies.ensureLoaded(active);
      if (this.isCurrentView('series')) this.series.ensureLoaded(active);
      this.searchPrewarm.schedule('account');
      if (!results.every(Boolean)) throw new Error('Account refresh was incomplete');
    })();
    this.playlistRefreshPromise = task;
    const settled = (): void => {
      if (this.playlistRefreshPromise !== task) return;
      this.playlistRefreshPromise = null;
      this.schedulePlaylistRefresh(true, StorageService.getPlaylistRefreshIntervalMs() ?? undefined);
      this.scheduleEpgRefresh(true, StorageService.getEpgRefreshIntervalMs() ?? undefined);
    };
    return task.then(settled, err => {
      // A failed account load says why in Settings; its progress just goes.
      if (progress && this.loadProgress.isCurrent(progress) && !this.loadProgress.settled) {
        this.loadProgress.cancel(progress);
      }
      settled();
      throw err;
    });
  }

  private async refreshPlaylistInBackground(): Promise<void> {
    try {
      if (!StorageService.getPlaylists().some(isSourceEnabled)) return;
      await PlaylistService.refresh(undefined, { preserveOnFailure: true });
      this.player.syncCurrentIndex();
      await ChannelHealthService.initialize();

      const epgSources = this.epgSources();
      if (epgSources.length) {
        await EpgService.load(
          epgSources,
          PlaylistService.getEpgEligibleChannels(),
          () => this.refreshEpgDependentViews(),
        );
        await EpgService.refresh(() => this.refreshEpgDependentViews());
        this.refreshEpgDependentViews();
      } else {
        EpgService.reset();
        this.refreshEpgDependentViews();
      }
      this.scheduleEpgRefresh(true);

      const playlists = StorageService.getPlaylists();
      const xtreamAccounts = playlists
        .filter((playlist) =>
          playlist.source === 'xtream' && playlist.xtream && isSourceEnabled(playlist));
      this.tabBar.setSections(xtreamAccounts.length > 0);
      this.tabBar.setAccounts(xtreamAccounts, this.activeXtreamAccount()?.id ?? '');
      this.channelList.render();
      this.sidebar.refresh();
      this.livePreview?.refresh();
      this.showLiveCategoryNotices();
    } catch (err) {
      log.error('Automatic playlist refresh failed:', err);
    }
  }

  // Only a load started from Settings (a playlist added, an account loaded
  // or updated) shows the progress panel; launch keeps the loading screen.
  private async loadData(
    forceEpgRefresh = false,
    fromSettings = this.isCurrentView('settings'),
  ): Promise<void> {
    const done = log.time('loadData');
    const loadStarted = perfStart();
    const revision = ++this.dataLoadRevision;
    this.loadingData = true;
    this.loadPanelDismissed = false;
    let progress = 0;
    show(this.views.loading);
    this.showView('loading');
    this.stopEpgRefresh();
    this.stopPlaylistRefresh();
    if (this.playlistRefreshPromise) await this.playlistRefreshPromise;

    this.applyDisplayTz();
    this.epgGrid.resetDay(); // re-pick today; a tz change invalidates the remembered day index

    try {
      const playlists = StorageService.getPlaylists();
      log.info('Configured playlists:', playlists.length);
      if (!playlists.length) {
        log.info('No playlists configured — opening settings');
        // Clear in-memory state so the channel list does not show stale
        // channels if the user navigates back from settings (e.g. with BACK).
        PlaylistService.reset();
        EpgService.reset();
        // No account at all: drop Movies/Series (Xtream-only) and any stale
        // account avatars so the docked tab bar shows Live/Settings/Search only.
        this.tabBar.setSections(false);
        this.tabBar.setAccounts([], '');
        this.channelList.render();
        this.showView('settings');
        this.settings.render();
        showToast(t('app.welcome'));
        return;
      }

      const xtreamAccounts = StorageService.getPlaylists()
        .filter((p) => p.source === 'xtream' && p.xtream && isSourceEnabled(p));
      const catalogAccount = this.activeXtreamAccount();
      progress = this.beginLoadProgress(
        catalogAccount ? ['channels', 'movies', 'series'] : ['channels'],
        fromSettings,
      );
      // Set before the channels land, so a load sent to the background
      // leaves Movies and Series one key away.
      this.tabBar.setSections(StorageService.getPlaylists()
        .some((p) => p.source === 'xtream' && isSourceEnabled(p)));
      this.tabBar.setAccounts(xtreamAccounts, catalogAccount?.id ?? '');

      const loadingText = $('#loading-text');
      if (loadingText) loadingText.textContent = t('app.loadingChannels');
      let lastProgressAt = 0;
      const playlistLoad = perfStart();
      await PlaylistService.load(update => {
        this.loadProgress.update(progress, 'channels', channelLoadFraction(update));
        if (!loadingText) return;
        const now = Date.now();
        if (now - lastProgressAt < 250) return;
        lastProgressAt = now;
        loadingText.textContent = t('app.loadingChannelsProgress', {
          processed: update.channelsProcessed,
          kept: update.channelsKept,
        });
      });
      perfEnd('app.playlistLoad', playlistLoad);
      this.player.syncCurrentIndex();
      const health = perfStart();
      await ChannelHealthService.initialize();
      perfEnd('app.channelHealth', health);
      log.info('Channels loaded:', PlaylistService.channels.length,
        '| groups:', PlaylistService.groups.length,
        '| epgSources:', PlaylistService.epgSources);
      const epgSources = this.epgSources();
      if (epgSources.length) log.info('Using EPG sources:', epgSources);
      else {
        log.warn('No EPG sources configured');
        EpgService.reset();
      }
      const epgChannels = PlaylistService.getEpgEligibleChannels();
      this.loadProgress.settle(progress, 'channels', true);

      // A load sent to the background left the user wherever they went.
      const released = !this.isCurrentView('loading');
      const rendered = perfStart();
      if (!released) this.showHome();
      this.channelList.setLoading(false);
      this.channelList.render();
      perfEnd('ui.channelRender', rendered);
      perfEndNextFrame('ui.channelPaint', rendered);

      showToast(tp('app.channelsLoaded', PlaylistService.channels.length));
      // Let the load confirmation finish before a new-category notice replaces it.
      setTimeout(() => this.showLiveCategoryNotices(), 3000);

      this.scanReminders();
      ReminderService.reschedulePending();

      if (!released && StorageService.getAutoPlay()) {
        // The per-stream key survives customization and provider reshuffles.
        const lastCh = PlaylistService.resolveLastChannelIndex(
          StorageService.getLastChannelKey(),
          StorageService.getLastChannel(),
        );
        const last = PlaylistService.channels[lastCh];
        // A locked channel must not open a PIN prompt over a cold start.
        if (last && ParentalControlService.decision(liveParentalRequest(last)).allowed) {
          log.info('Auto-play resuming last channel index', lastCh);
          this.markFirstPlaying();
          this.playChannel(lastCh);
          this.returnHome = true;
        }
      }

      // A large saved guide must not hold channels or remote input behind loading.
      void this.restoreEpgAfterChannels(epgSources, epgChannels, forceEpgRefresh, revision);
      this.schedulePlaylistRefresh(true);
      this.searchPrewarm.schedule('startup');
      if (catalogAccount) this.preloadCatalog(catalogAccount, progress);
    } catch (err) {
      this.loadProgress.cancel(progress);
      log.error('loadData failed:', err);
      this.showView('settings');
      this.settings.render();
      showToast(t('app.loadFailed'));
    } finally {
      this.loadingData = false;
      this.channelList.setLoading(false);
      hide(this.views.loading);
      perfEnd('app.loadData', loadStarted);
      done();
    }
  }

  // Tracing only: when the auto-played channel first renders video.
  private markFirstPlaying(): void {
    const marked = perfStart();
    if (!marked) return;
    const video = $('#video-player');
    if (!video) return;
    const onPlaying = (): void => {
      video.removeEventListener('playing', onPlaying);
      perfEnd('player.autoplayToPlaying', marked);
      perfMark('player.firstPlaying');
    };
    video.addEventListener('playing', onPlaying);
  }

  // The panel waits a moment, so a load from cache never flashes it.
  private beginLoadProgress(parts: LoadPart[], showPanel: boolean): number {
    this.clearLoadPanelTimer();
    // A dismissal holds for its own load only; while the channels still load
    // behind one, the keys stay released.
    if (!this.loadingData) this.loadPanelDismissed = false;
    const session = this.loadProgress.start(parts);
    if (!showPanel) {
      if (this.loadPanel.visible) this.loadPanel.hide();
      return session;
    }
    this.loadPanelTimer = setTimeout(() => {
      this.loadPanelTimer = null;
      if (!this.loadProgress.isCurrent(session) || this.loadProgress.settled
        || this.loadPanelDismissed) return;
      this.loadPanel.show(this.loadProgress.rows());
    }, CONFIG.LOAD_PROGRESS.SHOW_DELAY_MS);
    return session;
  }

  private syncLoadPanel(): void {
    const rows = this.loadProgress.rows();
    if (!this.loadPanel.visible) return;
    if (!rows.length) {
      this.clearLoadPanelTimer();
      this.loadPanel.hide();
      return;
    }
    this.loadPanel.update(rows);
    if (!this.loadProgress.settled) return;
    // Hold the finished rows long enough to read, then step aside.
    this.clearLoadPanelTimer();
    this.loadPanelTimer = setTimeout(() => {
      this.loadPanelTimer = null;
      if (this.loadProgress.settled) this.loadPanel.hide();
    }, CONFIG.LOAD_PROGRESS.HIDE_DELAY_MS);
  }

  private clearLoadPanelTimer(): void {
    if (this.loadPanelTimer === null) return;
    clearTimeout(this.loadPanelTimer);
    this.loadPanelTimer = null;
  }

  private dismissLoadProgress(): void {
    this.loadPanelDismissed = true;
    this.clearLoadPanelTimer();
    if (!this.loadingData || !this.isCurrentView('loading')) return;
    // The channels are still loading: open Live now; the list fills in once they land.
    hide(this.views.loading);
    this.channelList.setLoading(true);
    this.showView('channels');
    this.channelList.render();
    this.tabBar.focus();
  }

  // Fill a cold Movies and Series catalog after the channels, so Search and
  // the progress panel have it; a cached one counts as loaded.
  private preloadCatalog(account: PlaylistEntry, session: number): void {
    const catalog = this.trackCatalogProgress(account.id, session);
    const { movies, series } = preloadAccountCatalog(account);
    const track = (resource: 'vod_all' | 'series_all', task: Promise<CatalogPreloadOutcome>): Promise<void> =>
      task.then(
        outcome => {
          if (outcome === 'skipped') this.loadProgress.drop(session, resource === 'vod_all' ? 'movies' : 'series');
          else catalog.settle(resource);
        },
        (err: unknown) => catalog.settle(resource, err),
      );
    void Promise.all([track('vod_all', movies), track('series_all', series)]).then(() => catalog.finish());
  }

  // Moves the Movies and Series rows with the account's category loads.
  // `finish` settles a row nothing reported on, then stops listening.
  private trackCatalogProgress(accountId: string, session: number): {
    settle: (resource: 'vod_all' | 'series_all', error?: unknown) => void;
    finish: (error?: unknown) => void;
  } {
    const part = (resource: 'vod_all' | 'series_all'): LoadPart => resource === 'vod_all' ? 'movies' : 'series';
    const off = onCatalogLoadProgress(update => {
      if (update.accountId !== accountId) return;
      this.loadProgress.update(session, part(update.resource),
        fractionOf(update.categoriesDone, update.categoriesTotal));
    });
    const settle = (resource: 'vod_all' | 'series_all', error?: unknown): void => {
      // Cleared or replaced by an account update or removal, which owns it now.
      if (error !== undefined && isXtreamRequestCancelled(error)) this.loadProgress.drop(session, part(resource));
      else this.loadProgress.settle(session, part(resource), error === undefined);
    };
    return {
      settle,
      finish: (error?: unknown) => {
        off();
        settle('vod_all', error);
        settle('series_all', error);
      },
    };
  }

  private async restoreEpgAfterChannels(
    sources: EpgSource[],
    channels: Channel[],
    force: boolean,
    revision: number,
  ): Promise<void> {
    if (!sources.length) return;
    const publish = (): void => {
      if (revision !== this.dataLoadRevision) return;
      this.refreshEpgDependentViews();
      if (this.isCurrentView('epg')) this.epgGrid.render();
    };
    try {
      const restored = perfStart();
      await EpgService.restoreCached(sources, channels);
      perfEnd('epg.restoreCached', restored);
      if (revision !== this.dataLoadRevision) return;
      publish();
      if (force || StorageService.getEpgRefreshIntervalMs() === null) {
        await EpgService.refresh(publish, force);
        if (revision !== this.dataLoadRevision) return;
        publish();
        this.scheduleEpgRefresh(true, StorageService.getEpgRefreshIntervalMs() ?? undefined);
      } else {
        this.scheduleEpgRefresh(true);
      }
    } catch (err) {
      if (revision !== this.dataLoadRevision) return;
      log.error('EPG load failed:', err);
      this.scheduleEpgRefresh(true, StorageService.getEpgRefreshIntervalMs() ?? undefined);
    }
  }

  // New Live categories are announced only over the channel list, never over
  // fullscreen playback; otherwise they wait for the next visit.
  private showLiveCategoryNotices(): void {
    if (this.loadingData || !this.isCurrentView('channels')
      || !PlaylistService.hasLiveCategoryNotices()) return;
    const notices = PlaylistService.takeLiveCategoryNotices();
    const messages = notices.map(notice =>
      tp('liveCategories.newToast', notice.count, { name: notice.accountName }));
    log.info('Xtream Live categories announced', 'event=xtream.category_filter.announced',
      `count=${String(notices.reduce((sum, notice) => sum + notice.count, 0))}`,
      `items=${String(notices.length)}`);
    showToast(messages.join(' '), 3000 * messages.length);
  }

  private isCurrentView(name: ViewName): boolean {
    return this.viewStack[this.viewStack.length - 1] === name;
  }

  private leaveParentalControls(): void {
    this.settings.render();
    this.showView('settings');
  }

  private showView(name: ViewName, preserveChannelFocus = false, resumeChannelFocus = false): void {
    // Every way out of the manager (Back, color keys, tab bar, a reminder)
    // ends management so concealment returns; the manager never stays stacked.
    if (name !== 'parental-controls' && this.isCurrentView('parental-controls')) {
      this.parentalControls.close();
      this.parentalPinPrompt.dismissManagement();
      ParentalControlService.endManagement();
      this.viewStack = ['settings'];
    }
    this.historyDropdown?.close('view-change');
    // webOS plays one media element at a time: leaving Satellite frees the tuner's.
    if (name !== 'satellite') this.satellite?.deactivate();
    if (name !== 'satellite-tools') this.satelliteTools?.close();
    this.livePreview?.beforeViewChange(name);
    if (name !== 'channels' && this.channelList.isEditing) this.channelList.exitEditMode();
    // Re-assert the saved appearance on every view transition.
    applyTheme(StorageService.getTheme());
    applyOverlayStyle(StorageService.getOverlayStyle());
    applyTextSize(StorageService.getTextSize());
    applyAnimationMode(StorageService.getAnimationMode());
    this.player.closeSubtitleSearch(); // never let the subtitle overlay linger across a view change
    this.player.closeSubtitleOffset(); // never let the subtitle-sync overlay linger across a view change
    this.player.closeTitleInfo();
    this.player.closeEpisodes();
    this.epgGrid.dismissPrompt(); // never let the catch-up prompt linger across a view change
    this.search.dismissPrompt();
    this.settings.dismissPrompt();
    this.reminderManager.dismissPrompt();
    for (const [key, el] of Object.entries(this.views)) {
      if (key === 'loading') continue;
      if (key === name) show(el);
      else hide(el);
    }

    if (name !== 'player') this.returnHome = false;
    if (name === 'player') {
      if (this.viewStack[this.viewStack.length - 1] !== name) this.viewStack.push(name);
    } else if (name !== this.viewStack[this.viewStack.length - 1]) {
      this.viewStack = [name];
    }

    // The docked tab bar shows on the section views and hides on the full-screen
    // player / EPG (and the loading splash), which render edge-to-edge.
    const section = sectionForView(name);
    if (name !== 'search') this.cancelVoiceSearch();
    this.tabBar.setShown(section !== null);

    // Focus the channel entry point on entry — but not while the tab bar holds
    // focus (a live Left/Right preview updates the view beneath it without
    // stealing the focus ring). No-op on first load (render runs after).
    if (name === 'channels' && !this.tabBar.focused && !preserveChannelFocus) {
      this.channelList.highlightEntryPoint(resumeChannelFocus);
    }

    // Keep the active tab bound to the shown section view (so returning from
    // Settings, EPG, the player, etc. updates the underline). Skipped while the
    // search box is open — it overlays other views but stays "Search".
    if (section && !this.tabBar.searchOpen) this.tabBar.setActive(section);
    this.livePreview?.refresh();
    if (name === 'channels') this.showLiveCategoryNotices();
  }

  // Map a tab-bar section to its view and show it (Live = the channels view).
  private switchSection(section: Section): void {
    if (section !== 'live' && this.channelList.isEditing) this.channelList.exitEditMode();
    if (section !== 'movies' && section !== 'search') this.movies.deactivate();
    if (section !== 'series' && section !== 'search') this.series.deactivate();
    if (section !== 'search') this.search.deactivate();
    if (section === 'live') {
      if (!this.livePreview.returnFromFullscreen(false)) {
        this.player.stop();
        this.showView('channels');
        this.channelList.render();
        // A switch from the bar lands on the entry point the bar's Down resumes.
        if (this.tabBar.focused) this.channelList.highlightEntryPoint();
      }
      return;
    }
    this.player.stop();
    if (section === 'home') {
      this.showView('home');
      this.home.open();
      return;
    }
    if (section === 'satellite') {
      this.showView('satellite');
      this.satellite.open();
      return;
    }
    if (section === 'epg') { this.openEpg(); return; }
    if (section === 'movies') {
      this.showView('movies');
      const account = this.activeXtreamAccount();
      if (account) {
        this.movies.show(account)
          .catch((err) => log.error(
            'Movies open failed',
            'event=xtream.view.open.failed',
            'operation=movies',
            err,
          ));
      }
      return;
    }
    if (section === 'series') {
      this.showView('series');
      const seriesAccount = this.activeXtreamAccount();
      if (seriesAccount) {
        this.series.show(seriesAccount)
          .catch((err) => log.error(
            'Series open failed',
            'event=xtream.view.open.failed',
            'operation=series',
            err,
          ));
      }
      return;
    }
    if (section === 'settings') {
      this.settings.render();
      this.showView('settings');
      return;
    }
    if (section === 'recordings') {
      this.showView('recordings');
      void this.recordings.open();
      return;
    }
    // Search: keep the current view, under the recent-searches dropdown; the
    // results view covers it once a query is typed (handleSearchQuery).
    // Remember where to return to.
    if (this.viewStack[this.viewStack.length - 1] !== 'search') {
      this.viewBeforeSearch = this.viewStack[this.viewStack.length - 1];
      // Left over from a search that ended by switching section.
      this.searchDetailViews.clear();
    }
    // Prep the results (loads the catalog once) into the still-hidden search view.
    this.search.open(this.activeXtreamAccount())
      .catch((err) => log.error(
        'Search open failed',
        'event=xtream.view.open.failed',
        'operation=search',
        err,
      ));
    this.lastSearchQuery = '';
    this.tabBar.afterSearchExpanded(() => {
      const skip = this.lastSearchQuery.trim() ? 'typed'
        : this.voiceListening || this.tabBar.micFocused ? 'voice'
          : this.historyDropdown.isOpen ? 'open'
            : this.tabBar.accountMenuOpen ? 'account-menu' : '';
      if (skip) {
        log.debug('Recent searches deferred open skipped', 'event=search.history.open.skipped', `reason=${skip}`);
        return;
      }
      this.openHistoryDropdown();
    });
  }

  // The tab bar's search box query changed: show the results view over the
  // current one while non-empty; when cleared, restore the underlying view
  // and drop the recent searches back down over it.
  private handleSearchQuery(query: string): void {
    this.cancelVoiceSearch();
    this.lastSearchQuery = query;
    this.search.scheduleQuery(query);
    const hasQuery = query.trim().length > 0;
    const current = this.viewStack[this.viewStack.length - 1];
    const onSearch = current === 'search';
    if (hasQuery) {
      this.historyDropdown.close('typed');
      if (!onSearch) this.showView('search');
      return;
    }
    const onResultDetail = (current === 'movies' || current === 'series')
      && this.searchDetailViews.has(current);
    if (onSearch || onResultDetail) this.restoreViewBeforeSearch();
    this.openHistoryDropdown();
  }

  // Show the view Search opened over. A result's detail left in a catalog view
  // is dropped; the returned-to catalog keeps its browse unless a deep link
  // interrupted its load or the account changed under Search.
  private restoreViewBeforeSearch(): void {
    const rv = this.viewBeforeSearch ?? 'channels';
    const catalog = rv === 'movies' || rv === 'series' ? rv : null;
    const reopen = catalog && this.searchDetailViews.has(catalog) ? catalog : null;
    this.searchDetailViews.forEach((view) => { if (view !== reopen) this[view].deactivate(); });
    const details = this.searchDetailViews.size;
    this.searchDetailViews.clear();
    this.showView(rv);
    if (reopen) this[reopen].leaveDeepLink();
    const account = this.activeXtreamAccount();
    log.debug(
      'Search left; view restored',
      'event=search.view.restored',
      `source=${rv}`,
      `count=${String(details)}`,
      `reason=${reopen ? (account ? 'browse-restored' : 'no-account') : 'shown'}`,
      `filter=${this.tabBar.activeSection}`,
    );
    if (catalog) this[catalog].ensureLoaded(account);
  }

  private openHistoryDropdown(): boolean {
    const anchor = this.tabBar.searchOpen ? this.tabBar.searchAnchor() : null;
    if (anchor && this.historyDropdown.open(anchor)) return true;
    log.debug(
      'Recent searches not opened',
      'event=search.history.open.skipped',
      `reason=${anchor ? 'empty' : 'no-anchor'}`,
    );
    return false;
  }

  // The search box was closed: clear it and return to the view it opened from
  // (showView re-syncs the active tab, since the box is already collapsed).
  private handleSearchClose(): void {
    this.cancelVoiceSearch();
    this.search.deactivate();
    this.search.setQuery('');
    this.restoreViewBeforeSearch();
    this.viewBeforeSearch = null;
  }

  // Show the guide and refresh its data in the background (shared by the EPG
  // tab and the red-key shortcut).
  private openEpg(channelIndex?: number): void {
    this.epgGrid.focusChannel(channelIndex ?? this.player.getCurrentIndex());
    this.showView('epg');
    this.epgGrid.render(true);
    const renderEpg = () => {
      this.refreshEpgDependentViews();
      this.epgGrid.render();
    };
    EpgService.refresh(renderEpg).then(() => {
      renderEpg();
    });
  }

  private refreshEpgDependentViews(): void {
    this.applyDisplayTz();
    this.home.refresh();
    this.channelList.render();
    this.livePreview.refresh();
    this.player.refreshEpg();
    void this.search.refreshPrograms();
    this.searchPrewarm.schedule('epg');
  }

  private openReminderManager(origin: 'settings' | 'epg' | 'home'): void {
    this.reminderManagerOrigin = origin;
    this.showView('reminders');
    this.reminderManager.open();
  }

  private authorizeLiveEditing(name: string, proceed: () => void): void {
    const guarded = ParentalControlService.guardsLiveEditing;
    log.info('Parental settings guard', 'event=parental.guard', 'action=live-edit',
      `guarded=${String(guarded)}`);
    if (!guarded) {
      proceed();
      return;
    }
    this.parentalPinPrompt.showVerify(t('parental.enterFor', { name }), proceed);
  }

  private authorizeSourceRemoval(id: string, proceed: () => void, turnOff = false): void {
    const guarded = ParentalControlService.guardsSourceRemoval(id);
    log.info('Parental settings guard', 'event=parental.guard',
      `action=${turnOff ? 'source-turn-off' : 'source-remove'}`, `source=${encodeURIComponent(id)}`,
      `guarded=${String(guarded)}`);
    if (!guarded) {
      proceed();
      return;
    }
    const name = StorageService.getPlaylists().find(entry => entry.id === id)?.name ?? '';
    this.parentalPinPrompt.showVerify(
      t(turnOff ? 'parental.enterToTurnOff' : 'parental.enterToRemove', { name }), proceed);
  }

  // A satellite channel picked in Search: the Satellite section, on it.
  private openSatelliteChannel(serviceKey: string): void {
    if (SatelliteScanSession.busy) {
      showToast(t('satellite.scanInProgress'));
      return;
    }
    this.tabBar.closeSearch();
    this.tabBar.blur();
    this.satellite.queueChannel(serviceKey);
    this.tabBar.setActive('satellite');
    this.switchSection('satellite');
  }

  // Settings' satellite tools take the whole screen; Back returns to Settings.
  private openSatelliteTool(tool: SatelliteTool): void {
    this.showView('satellite-tools');
    void this.satelliteTools.open(tool);
  }

  private openParentalControls(): void {
    const open = () => {
      this.showView('parental-controls');
      this.parentalControls.open();
      ParentalControlService.logState('manager-opened');
    };
    if (!ParentalControlService.configured) {
      this.parentalPinPrompt.showCreate(open);
      return;
    }
    this.parentalPinPrompt.showVerify(t('settings.parentalControls'), open);
  }

  // Down/Select/Back from the bar, or a click on a tab: switch to the section
  // and drop focus into content.
  private enterSection(section: Section, via: 'key' | 'pointer'): void {
    this.tabBar.setActive(section);
    // Back into the shown section: re-opening it would drop unsaved edits and
    // the position the ring comes back to.
    // Satellite waits for a background scan, which holds the tuner.
    if (section === 'satellite' && SatelliteScanSession.busy) {
      showToast(t('satellite.scanInProgress'));
      return;
    }
    const shownView = this.viewStack[this.viewStack.length - 1];
    // Satellite tools sit under Settings' tab but are not Settings itself.
    if (via === 'key' && shownView !== 'satellite-tools' && sectionForView(shownView) === section) {
      if (section === 'settings') {
        this.settings.resumeFocus();
        return;
      }
      // The catalog resumes its tile even when a wheel-scrolled rail no
      // longer renders it; enter('resume') would fall back to the first.
      if (section === 'movies' || section === 'series') {
        (section === 'movies' ? this.movies : this.series).resumeFocus(this.tabBar.returnedFromTop);
        return;
      }
      // A view scope without keys of its own (a plain `view.*`) has nothing to resume.
      const owner = Focus.owner();
      if (owner?.logical) owner.enter('resume');
      return;
    }
    this.switchSection(section);
    // The pointer still rests on the tab, so the content's focus waits for a
    // key. Search keeps the keys in its own box.
    if (via === 'pointer' && section !== 'search') {
      FocusRing.defer(this.viewStack[this.viewStack.length - 1]);
    }
  }

  private showHome(): void {
    this.movies.deactivate();
    this.series.deactivate();
    this.search.deactivate();
    this.showView('home');
    this.home.open();
  }

  // A second Back within 3 s leaves the app.
  private backToExit(): void {
    const now = Date.now();
    if (now - this.backPressTime < 3000) {
      void this.exitApp();
    } else {
      this.backPressTime = now;
      showToast(t('app.exitHint'));
    }
  }

  // A Continue watching tile opens its title's detail page; Back returns Home.
  private openHomeResume(entry: ResumeEntry): void {
    if (entry.kind === 'vod') {
      this.openHomeTitle({ kind: 'vod', item: {
        accountId: entry.accountId, streamId: entry.itemId, name: entry.name, poster: entry.poster,
        rating: '', categoryId: entry.categoryId ?? '', containerExtension: entry.ext,
      } });
      return;
    }
    const seriesId = entry.watchlistOwner?.itemId;
    if (!seriesId) {
      this.enterSection('series', 'key');
      return;
    }
    this.openHomeTitle({ kind: 'series', item: {
      accountId: entry.accountId, seriesId, name: entry.name, poster: entry.poster,
      rating: '', categoryId: entry.categoryId ?? '',
    } });
  }

  // A row's See all opens its full list in the row's own section.
  private openHomeSeeAll(row: HomeRow, model: HomeModel): void {
    if (row === 'recent' || row === 'favorites') {
      this.enterSection('live', 'key');
      this.channelList.showGroup(row === 'recent' ? 'builtin:recently-watched' : 'builtin:favorites');
      return;
    }
    if (row === 'reminders') {
      this.openReminderManager('home');
      return;
    }
    const account = this.activeXtreamAccount();
    if (!account) return;
    if (row === 'resume' || row === 'watchlist') {
      // The row mixes movies and series; its newest title picks the section.
      const newest = row === 'resume' ? model.resume.items[0]?.kind : model.watchlist.items[0]?.kind;
      const view = newest === 'episode' || newest === 'series' ? 'series' : 'movies';
      this.showView(view);
      this[view].openCollection(account, row === 'resume' ? 'continue' : 'watchlist').catch((err) => log.error(
        'Open from Home failed', 'event=xtream.view.open.failed', 'operation=home_see_all', err));
      return;
    }
    // Movies sorted the row's way; the sort stays, as if picked there.
    StorageService.setCatalogSort('vod', { by: row === 'top' ? 'rating' : 'added', direction: 'desc' });
    this.enterSection('movies', 'key');
  }

  // A title on Home opens its detail page; Back returns Home.
  private openHomeTitle(title: HomeTitle): void {
    const account = this.activeXtreamAccount();
    if (!account || account.id !== title.item.accountId) return;
    const back = () => this.showHome();
    const failed = (err: unknown) => log.error(
      'Open from Home failed', 'event=xtream.view.open.failed', 'operation=home_title', err);
    if (title.kind === 'vod') {
      this.showView('movies');
      this.movies.openItem(account, title.item, back).catch(failed);
      return;
    }
    this.showView('series');
    this.series.openItem(account, title.item, back).catch(failed);
  }

  private goLive(): void {
    this.movies.deactivate();
    this.series.deactivate();
    this.search.deactivate();
    this.player.stop();
    this.tabBar.setActive('live');
    this.showView('channels');
    this.channelList.render();
  }

  // Sources the next Search open will read; an open Search stores its own.
  private searchPrewarmSources(): SearchPrewarmSource[] {
    const current = this.viewStack[this.viewStack.length - 1];
    if (current === 'search' || this.tabBar.searchOpen) return [];
    const sources: SearchPrewarmSource[] = [];
    const playlist = PlaylistService.getChannelCacheSource()?.record;
    if (playlist) sources.push({ ...playlist });
    for (const record of EpgService.getProgrammeCacheRecords()) {
      sources.push({ store: EPG_STORE, key: record.url, timestamp: record.timestamp });
    }
    const account = this.activeXtreamAccount();
    if (account) {
      sources.push(
        { store: CATALOG_STORE, key: `${account.id}|vod_all` },
        { store: CATALOG_STORE, key: `${account.id}|series_all` },
      );
    }
    return sources;
  }

  // A removed account's channels, guide, catalog, and history go at once, not
  // at the next refresh; the Movies and Series tabs follow the accounts left.
  private forgetRemovedAccounts(ids: string[]): void {
    const removal = forgetXtreamAccounts(ids, () =>
      EpgService.updateSources(this.epgSources(), PlaylistService.getEpgEligibleChannels()));
    // Sources can change before init builds the views.
    if (!this.tabBar) return;
    this.settings.forgetEpgOffsets(removal.epgUrls);
    this.search.invalidateCatalog();
    for (const id of ids) {
      this.movies.invalidateAccount(id);
      this.series.invalidateAccount(id);
    }
    const accounts = StorageService.getPlaylists()
      .filter(source => source.source === 'xtream' && source.xtream && isSourceEnabled(source));
    this.tabBar.setSections(StorageService.getPlaylists()
      .some(source => source.source === 'xtream' && isSourceEnabled(source)));
    this.tabBar.setAccounts(accounts, this.activeXtreamAccount()?.id ?? '');
    this.player.syncCurrentIndex();
    this.channelList.render();
    this.sidebar.refresh();
    this.livePreview?.refresh();
    void removal.done.then(() => this.refreshEpgDependentViews(), () => undefined);
  }

  private activeXtreamAccount(): PlaylistEntry | null {
    const accounts = StorageService.getPlaylists()
      .filter((p) => p.source === 'xtream' && p.xtream && isSourceEnabled(p));
    const selId = StorageService.getSelectedXtreamAccountId();
    return accounts.find((a) => a.id === selId) ?? accounts[0] ?? null;
  }

  // A different Xtream account was picked in the avatar dropdown: persist it and
  // reload whichever account-scoped section is showing. Live/Settings just store.
  private selectXtreamAccount(id: string): void {
    StorageService.setSelectedXtreamAccountId(id);
    ParentalControlService.lock('account-switched');
    const account = this.activeXtreamAccount();
    if (!account) return;
    log.info('Xtream account switched to', account.name);
    this.searchPrewarm.schedule('account');
    this.tabBar.setAccounts(
      StorageService.getPlaylists()
        .filter((p) => p.source === 'xtream' && p.xtream && isSourceEnabled(p)),
      account.id,
    );
    this.reopenAccountSection(account);
  }

  private reopenAccountSection(account: PlaylistEntry): void {
    const current = this.viewStack[this.viewStack.length - 1];
    if (current === 'movies') {
      this.movies.open(account)
        .catch((err) => log.error(
          'Movies reopen failed',
          'event=xtream.view.open.failed',
          'operation=movies_reopen',
          err,
        ));
    } else if (current === 'series') {
      this.series.open(account)
        .catch((err) => log.error(
          'Series reopen failed',
          'event=xtream.view.open.failed',
          'operation=series_reopen',
          err,
        ));
    }
    // Recent searches keep the box open over Live/Guide, so the stack may not
    // say 'search' even though the box will search the new account next.
    if (current === 'search' || this.tabBar.searchOpen) {
      this.search.open(account)
        .then(() => this.search.setQuery(this.lastSearchQuery))
        .catch((err) => log.error(
          'Search reopen failed',
          'event=xtream.view.open.failed',
          'operation=search_reopen',
          err,
        ));
    }
  }

  // Rebuild every surface that drops concealed content. Lists re-derive from the
  // filtered channels and catalogs; stored favorites/history are never touched.
  private onParentalLocksChanged(concealmentChanged: boolean): void {
    if (concealmentChanged) {
      PlaylistService.applyCustomization();
      this.player.syncCurrentIndex();
      this.search.invalidateCatalog();
    }
    const current = this.viewStack[this.viewStack.length - 1];
    if (current === 'channels') this.channelList.render();
    else if (current === 'epg') this.epgGrid.render();
    else if (current === 'settings' && concealmentChanged) this.settings.refreshCollectionCounts();
    // The search box can be open over another view, with Search still live behind it.
    if (current === 'search' || this.tabBar.searchOpen) {
      if (concealmentChanged) void this.search.refreshConcealment();
      else this.search.refreshLocks();
    }
    const account = this.activeXtreamAccount();
    // A hidden catalog keeps its browse, so it reloads with the new locks when shown.
    if (account) {
      if (current !== 'movies') this.movies.invalidateAccount(account.id);
      if (current !== 'series') this.series.invalidateAccount(account.id);
    }
    if (account && (current === 'movies' || current === 'series')) {
      if (concealmentChanged) this.reopenAccountSection(account);
      else (current === 'movies' ? this.movies : this.series).refreshLocks();
    }
    this.sidebar.refresh();
    ReminderService.refreshParentalCopy();
    this.tabBar?.setParentalSession(ParentalControlService.sessionActive);
    // The Lock button came or went, shifting the search box under the panel.
    if (this.historyDropdown?.isOpen) this.openHistoryDropdown();
    if (concealmentChanged) this.livePreview?.refresh();
  }

  private playChannel(index: number, catchup?: CatchupInfo, scope: ChannelScope | null = null): void {
    this.player.play(index, catchup, scope, false);
  }

  private bindReminderLifecycle(): void {
    setInterval(() => this.scanReminders(), CONFIG.REMINDER_SCAN_INTERVAL);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.scanReminders();
    });
    // "Watch now" on a dev-mode reminder alert relaunches us with a channel key.
    document.addEventListener('webOSRelaunch', (e) => {
      this.handleLaunchParams((e as CustomEvent).detail, 'relaunch');
    });
  }

  // webOS 22+ names the system object webOSSystem; older TVs only have PalmSystem.
  private coldLaunchParams(): unknown {
    const w = window as unknown as {
      webOSSystem?: { launchParams?: string };
      PalmSystem?: { launchParams?: string };
    };
    return w.webOSSystem?.launchParams ?? w.PalmSystem?.launchParams;
  }

  private handleLaunchParams(raw: unknown, via: LaunchVia): void {
    routeLaunchParams(raw, via, {
      reminder: (params) => this.handleReminderLaunch(params),
      search: (query) => this.openSearchWithQuery(query),
    });
  }

  private openSearchBox(): void {
    if (!sectionForView(this.viewStack[this.viewStack.length - 1])) {
      this.sidebar.hide();
      this.menu.hide();
      this.player.stop();
      this.showView('channels');
      this.channelList.render();
    }
    if (!this.tabBar.searchOpen) this.tabBar.openSearch();
  }

  // The mic beside Search: open the search box with the keys left on the mic,
  // listen under a tooltip, then show the results for what was said, so OK
  // can listen again. A second press, or the mic losing focus, stops it.
  private toggleVoiceSearch(): void {
    if (this.voiceListening) {
      this.cancelVoiceSearch();
      return;
    }
    this.tabBar.openSearchOnMic();
    this.voiceListening = true;
    this.tabBar.setVoiceState('listening');
    const session = startVoiceSearch((outcome) => this.finishVoiceSearch(outcome));
    if (this.voiceListening) this.voiceSession = session;
  }

  // Nothing heard leaves the box as it was. No engine (a retail TV): the box
  // takes the caret under a hint, so the remote's mic fills it.
  private finishVoiceSearch(outcome: VoiceOutcome): void {
    if (!this.voiceListening) return;
    this.voiceListening = false;
    this.voiceSession = null;
    if (outcome.kind === 'unavailable') {
      this.tabBar.listenWithRemote();
      return;
    }
    this.tabBar.setVoiceState('idle');
    if (outcome.kind === 'text') {
      this.tabBar.showVoiceQuery(outcome.text);
      this.handleSearchQuery(outcome.text);
    }
  }

  private cancelVoiceSearch(): void {
    if (!this.voiceListening) return;
    const session = this.voiceSession;
    this.voiceListening = false;
    this.voiceSession = null;
    session?.cancel();
    this.tabBar.setVoiceState('idle');
  }

  private handleReminderLaunch(raw: unknown): boolean {
    const idx = ReminderService.resolveLaunchChannel(raw);
    if (idx >= 0) {
      log.info('Reminder launch — tuning channel index', idx);
      this.playChannel(idx);
      return true;
    }
    const concealed = ReminderService.resolveConcealedLaunchChannel(raw);
    if (!concealed) return false;
    this.playConcealedReminder(concealed.key, concealed.channel);
    return true;
  }

  // A launcher (a deep link) or voice asked for a query: open the search box
  // over a section view with it filled in, as a recent-search pick does.
  private openSearchWithQuery(query: string): void {
    this.openSearchBox();
    this.tabBar.setSearchQuery(query);
    this.tabBar.blur();
    this.handleSearchQuery(query);
    this.search.focusFirstResult();
  }

  // The PIN prompt keeps the hidden channel's name out, as the notification did.
  private playConcealedReminder(key: string, channel: Channel): void {
    log.info('Concealed reminder channel requested', 'event=parental.reminder.concealed',
      `channel=${key}`);
    ParentalControlService.authorize({ ...liveParentalRequest(channel, 'reminder'), label: '' }, () => {
      // The unlock reveals the channel, but lists rebuild only after this runs.
      PlaylistService.applyCustomization();
      const index = ReminderService.resolveChannelIndex(key);
      if (index >= 0) this.playChannel(index);
      else {
        log.warn('Unlocked reminder channel is missing', 'event=parental.reminder.missing',
          `channel=${key}`);
      }
    });
  }

  private scanReminders(): void {
    ReminderService.prune();
    // Dev mode: the interactive system alert is the single notification path,
    // so skip the in-app prompt (prune still runs to clean up ended reminders).
    if (ReminderService.devMode) return;
    this.showNextReminder();
  }

  private showNextReminder(): void {
    if (this.reminderPrompt.visible) return;
    const due = ReminderService.dueNow();
    const r = due[0];
    if (!r) return;
    const concealed = ReminderService.concealedChannel(r.channelKey);
    this.reminderPrompt.show(
      truncate(r.title, CONFIG.REMINDER.TITLE_MAX),
      truncate(r.channelName, CONFIG.REMINDER.CHANNEL_MAX),
      {
      onConfirm: () => {
        ReminderService.remove(r.channelKey, r.startMs);
        const idx = ReminderService.resolveChannelIndex(r.channelKey);
        if (idx >= 0) this.playChannel(idx);
        else if (concealed) this.playConcealedReminder(r.channelKey, concealed);
        this.showNextReminder();
      },
      onCancel: () => {
        ReminderService.remove(r.channelKey, r.startMs);
        if (this.viewStack[this.viewStack.length - 1] === 'reminders') {
          this.reminderManager.open();
        }
        this.showNextReminder();
      },
    }, concealed !== null);
  }

  // The one answer to "who gets the next key": handleKey routes by the owner,
  // the key diagnostic timeline names it, and FocusRing lets only its root
  // show a ring. A "button does nothing" report is usually an unexpected
  // owner. Prompts, the tab bar, the sidebar, and the player's overlays push
  // themselves while shown (the player view still routes the menu's and the
  // subtitle search's keys); below them the shown view owns the keys.
  private initFocusScopes(): void {
    const current = () => this.viewStack[this.viewStack.length - 1];
    const views = new Map<ViewName, FocusScope>();
    const own: Partial<Record<ViewName, FocusScope>> = {
      epg: this.epgGrid.focusScope,
      home: this.home.focusScope,
      satellite: this.satellite.focusScope,
      'satellite-tools': this.satelliteTools.focusScope,
      channels: this.channelList.focusScope,
      settings: this.settings.focusScope,
      'parental-controls': this.parentalControls.focusScope,
      movies: this.movies.focusScope,
      series: this.series.focusScope,
      search: this.search.focusScope,
      reminders: this.reminderManager.focusScope,
      recordings: this.recordings.focusScope,
    };
    for (const name of Object.keys(this.views) as ViewName[]) {
      views.set(name, own[name]
        ?? Focus.register({ id: `view.${name}`, root: this.views[name], leaveFor: { up: 'tabbar', left: 'tabbar' } }));
    }
    Focus.setBase(() => views.get(current()) ?? null);
    Focus.install();
  }

  // Left or Up off a view's edge: the keys go wherever the owner hands them
  // (the rail, for a section view).
  private leaveEdge(dir: 'up' | 'left' = 'up'): void {
    const owner = Focus.owner();
    if (dir === 'left') {
      // Left lands on the rail icon level with what had focus.
      const root = owner?.root();
      const key = owner?.focusKey;
      const el = root?.querySelector<HTMLElement>('.focused')
        ?? (key ? root?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) : null);
      const rect = el?.getBoundingClientRect();
      if (rect && rect.height) this.tabBar.enterNear(rect.top + rect.height / 2);
    }
    this.tabBar.enterTop(dir === 'up');
    owner?.leave(dir);
    // Consumed if the rail took the keys; never left for a later entry.
    this.tabBar.enterNear(null);
    this.tabBar.enterTop(false);
  }

  private handleKey(action: Action, event?: NumberEvent): void {
    if (this.loadingData && !this.loadPanelDismissed) {
      // Until the channels are in, only the progress panel takes keys.
      if (this.loadPanel.visible) this.loadPanel.handleAction(action);
      return;
    }
    const currentView = this.viewStack[this.viewStack.length - 1];
    const owner = Focus.owner();

    log.debug('Key routed', 'event=key.action', `action=${action}`,
      `view=${currentView}`, `owner=${owner?.id ?? 'none'}`,
      `number=${event ? String(event.number) : 'none'}`);

    // The digit OSD is body-mounted and outlives every view, so an abandoned
    // or committed entry must be cleared before a modal gets a chance to
    // swallow this.
    if (action === 'number_cancel') {
      hideNumberEntry();
      return;
    }
    if (action === 'number') hideNumberEntry();

    const playbackKeys = !owner || owner.id === 'view.player' || owner.id === 'player.controls'
      || owner.id === 'player.menu' || owner.id === 'player.sidebar';
    // Red records the live channel, Green switches the player, Yellow
    // reloads the stream; the menu lists the same actions.
    if (currentView === 'player' && playbackKeys
        && (action === 'red' || action === 'green' || action === 'yellow')) {
      this.sidebar.hide();
      this.menu.hide();
      if (action === 'red') {
        if (this.recording.recording || this.recording.canRecord()) this.recording.toggle();
        return;
      }
      this.player.handleAction(action);
      return;
    }
    // Blue opens and closes the full control panel, live and VOD alike.
    if (currentView === 'player' && playbackKeys && action === 'blue') {
      this.sidebar.hide();
      if (this.menu.visible) this.menu.hide();
      else {
        this.player.hideOSD();
        this.menu.show();
      }
      return;
    }

    // The scope that owns the keys (by tier, then latest push) takes them first.
    if (owner?.handle(action, event)) return;

    // Direct channel entry: echo the digits while KeyHandler buffers them, in
    // the two views that act on them (the guide and prompts ignore numbers).
    if (action === 'number_input') {
      if (currentView === 'channels' || currentView === 'player' || currentView === 'satellite') {
        showNumberEntry(event?.digits ?? '');
      }
      return;
    }

    // The manager owns its color keys (Lock all, Clear exceptions).
    if (currentView === 'parental-controls') {
      this.parentalControls.handleAction(action);
      return;
    }

    // Global shortcuts
    // While the channel list is in edit mode the color keys belong to the editor.
    const editingChannels = currentView === 'channels' && this.channelList.isEditing;
    // Satellite tools keep the color keys: leaving would abandon a scan.
    // Satellite keeps them for its full-screen channel list and menu.
    if (action === 'red' && currentView !== 'epg' && currentView !== 'player' && currentView !== 'satellite-tools'
        && currentView !== 'satellite' && currentView !== 'recordings' && !editingChannels) {
      this.sidebar.hide();
      this.menu.hide();
      this.player.stop();
      this.openEpg();
      return;
    }
    if (action === 'blue' && currentView !== 'settings' && currentView !== 'satellite-tools'
        && currentView !== 'satellite' && !editingChannels) {
      if (currentView === 'epg') this.epgGrid.deactivateFilters();
      this.sidebar.hide();
      this.menu.hide();
      this.player.stop();
      this.settings.render();
      this.showView('settings');
      return;
    }
    // Back handling
    if (action === 'back') {
      if (currentView === 'player') {
        if (this.sidebar.visible) {
          if (!this.sidebar.handleBack()) this.sidebar.hide();
        } else if (this.menu.visible) {
          // Let the menu step out of its audio sub-menu before closing.
          if (!this.menu.handleBack()) this.menu.hide();
        } else if (!this.livePreview.returnFromFullscreen(true)) {
          this.player.handleAction('back');
        }
        return;
      }
      if (currentView === 'movies') { this.movies.handleAction('back'); return; }
      if (currentView === 'series') { this.series.handleAction('back'); return; }
      if (currentView === 'search') { this.search.handleAction('back'); return; }
      if (currentView === 'epg') {
        if (this.epgGrid.isFilterOpen) {
          this.epgGrid.handleAction('back');
          return;
        }
        this.epgGrid.deactivateFilters();
        this.tabBar.setActive('live');
        this.channelList.render();
        this.showView('channels', false, true);
        return;
      }
      if (currentView === 'settings') {
        if (this.settings.dismissDropdown()) return;
        this.tabBar.setActive('live');
        this.channelList.render();
        this.showView('channels');
        return;
      }
      if (currentView === 'reminders') {
        this.reminderManager.handleAction('back');
        return;
      }
      if (currentView === 'recordings') {
        this.recordings.handleAction('back');
        return;
      }
      if (currentView === 'home') {
        this.home.handleAction('back');
        return;
      }
      if (currentView === 'satellite') {
        this.satellite.handleAction('back');
        return;
      }
      if (currentView === 'satellite-tools') {
        this.satelliteTools.handleAction('back');
        return;
      }
      if (currentView === 'channels') {
        if (this.livePreview.handleBack()) return;
        if (this.channelList.handleBack()) return;
        this.backToExit();
        return;
      }
    }

    // The first key into a section the pointer entered only shows its focus:
    // it must not act on an item nobody has seen yet.
    if (FocusRing.revealForKey(action)) return;

    // Delegate to active view
    switch (currentView) {
      case 'channels': {
        if (this.livePreview.handleAction(action)) break;
        const moved = this.channelList.handleAction(action, event);
        if ((action === 'up' || action === 'left') && !moved) this.leaveEdge(action);
        break;
      }
      case 'movies':
        this.movies.handleAction(action);
        break;
      case 'series':
        this.series.handleAction(action);
        break;
      case 'search':
        this.search.handleAction(action);
        break;
      case 'player':
        if (this.player.isVod()) {
          // The menu opens from the OSD's menu button; Left closes it.
          if (this.menu.visible) {
            if (action === 'up' || action === 'down' || action === 'select') this.menu.handleAction(action);
            else if (action === 'left') this.menu.hide();
          } else {
            this.player.handleAction(action, event);
          }
          break;
        }
        // Left/Right belong to the OSD while it shows a seek bar or holds the
        // ring; otherwise Left opens the sidebar. The menu opens only from the
        // OSD's menu button.
        if (action === 'left' || action === 'right') {
          if (this.sidebar.visible) this.sidebar.handleAction(action);
          else if (this.menu.visible) this.menu.hide();
          else if (action === 'left' && !this.player.canSeek() && !this.player.osdHasFocus()) this.sidebar.show();
          else this.player.handleAction(action, event);
        } else if (this.sidebar.visible && (
          action === 'up' || action === 'down' ||
          action === 'channel_up' || action === 'channel_down' ||
          action === 'select'
        )) {
          this.sidebar.handleAction(action);
        } else if (this.menu.visible && (
          action === 'up' || action === 'down' || action === 'select'
        )) {
          this.menu.handleAction(action);
        } else {
          this.player.handleAction(action, event);
        }
        break;
      case 'epg':
        this.epgGrid.handleAction(action, event);
        break;
      case 'settings':
        if (action === 'back') {
          this.channelList.render();
          this.showView('channels');
        } else if (!this.settings.handleAction(action) && (action === 'up' || action === 'left')) {
          this.leaveEdge(action);
        }
        break;
      case 'reminders':
        this.reminderManager.handleAction(action);
        break;
      case 'recordings':
        this.recordings.handleAction(action);
        break;
      case 'home':
        this.home.handleAction(action);
        break;
      case 'satellite':
        this.satellite.handleAction(action, event);
        break;
      case 'satellite-tools':
        this.satelliteTools.handleAction(action);
        break;
    }
  }

  // Moving the pointer across the player never opens or closes a panel; it
  // only keeps an open one up while the pointer is over it.
  private initPlayerPointer(): void {
    document.addEventListener('pointermove', (e: PointerEvent) => {
      if (this.viewStack[this.viewStack.length - 1] !== 'player') return;
      const target = e.target as HTMLElement;
      if (this.sidebar.visible) this.sidebar.handlePointerMove(!!target.closest('.player-sidebar'));
      if (this.menu.visible && target.closest('.player-menu')) this.menu.resetTimer();
    });
  }

  private onMenuAction(action: Action): void {
    this.handleKey(action);
  }

  private toggleChannelFavorite(ch: Channel): void {
    const key = channelKey(ch);
    StorageService.toggleFavorite(key);
    showToast(StorageService.getFavorites().includes(key)
      ? t('channel.favoriteAdded', { name: ch.name })
      : t('channel.favoriteRemoved', { name: ch.name }));
    this.channelList.render();
    this.sidebar.refresh();
  }


  private async onSettingsSaved(action: SaveAction): Promise<void> {
    const automatic = action === 'autosave';
    if (action === 'edit-channels') {
      this.tabBar.setActive('live');
      this.showView('channels');
      this.channelList.render();
      this.channelList.enterEditMode('builtin:all');
      return;
    }
    if (action === 'reset') {
      await clearAllCachedData();
      await StorageService.clearUserData();
      StorageService.clearAll();
      await StorageService.flush();
      log.info(
        'App reset completed',
        'event=persistence.reset.completed',
        'operation=clear',
      );
      location.reload();
      return;
    }
    const locale = await loadLocale(resolveLocale(StorageService.getLocalePreference()));
    if (locale !== getLocale()) {
      setLocale(locale);
      this.tabBar.refresh();
      ReminderService.reschedulePending();
      if (automatic) this.settings.render();
    }
    // Republish on 'apply' too: subtitle credentials and other display-only
    // settings never reach the phone page otherwise. Advisory, so it never
    // holds up closing Settings.
    void SetupClient.publishState();
    if (action === 'reload') {
      if (this.loadingData) return;
      const fromSettings = this.isCurrentView('settings');
      this.loadingData = true;
      const loadingText = $('#loading-text');
      if (loadingText) loadingText.textContent = t('app.loadingChannels');
      show(this.views.loading);
      this.showView('loading');
      this.search.invalidateCatalog();
      try {
        await Promise.all([clearCachedPlaylist(), clearCachedCatalog()]);
        await this.loadData(true, fromSettings);
      } catch (err) {
        log.error('Playlist reload failed:', err);
        this.showView('settings');
        showToast(t('app.loadFailed'));
      } finally {
        this.loadingData = false;
        hide(this.views.loading);
      }
      return;
    }
    // 'apply': only display settings changed — re-apply + re-render, no re-fetch.
    if (action === 'apply' || automatic) {
      this.search.invalidateCatalog();
      applyTheme(StorageService.getTheme());
      applyOverlayStyle(StorageService.getOverlayStyle());
      applyTextSize(StorageService.getTextSize());
      this.applyDisplayTz();
      this.epgGrid.resetDay();
      this.scheduleEpgRefresh();
      this.schedulePlaylistRefresh(false, StorageService.getPlaylistRefreshIntervalMs() ?? undefined);
    }
    if (automatic) return;
    this.channelList.render();
    this.showView('channels');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  installGlobalErrorHandlers();
  logEnvironment(CONFIG.VERSION);
  const app = new App();
  app.init().catch(err => {
    log.error('App init failed:', err);
    const loadingText = $('#loading-text');
    if (loadingText) loadingText.textContent = t('app.saveFailed');
  });
});
