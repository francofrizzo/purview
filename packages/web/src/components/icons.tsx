import {
  IconAlertTriangle,
  IconArchive as TablerArchive,
  IconArchiveOff,
  IconArrowBackUp,
  IconArrowDown as TablerArrowDown,
  IconArrowLeft as TablerArrowLeft,
  IconArrowsExchange,
  IconArrowsRightLeft,
  IconBracketsContain,
  IconBrandGithub as TablerBrandGithub,
  IconSparkles as TablerSparkles,
  IconTag as TablerTag,
  IconCode as TablerCode,
  IconFlask,
  IconFlaskOff,
  IconBug,
  IconPlugConnectedX,
  IconHierarchyOff,
  IconBook,
  IconStack2,
  IconBook2,
  IconLayoutSidebarRight,
  IconPictureInPictureOn,
  IconMinus,
  IconSend as TablerSend,
  IconBarbell,
  IconBolt as TablerBolt,
  IconHeartFilled as TablerHeartFilled,
  IconCheck as TablerCheck,
  IconClock as TablerClock,
  IconDownload as TablerDownload,
  IconFileImport as TablerFileImport,
  IconInbox as TablerInbox,
  IconShare as TablerShare,
  IconEye as TablerEye,
  IconEyeOff as TablerEyeOff,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconCoin,
  IconCopy as TablerCopy,
  IconDatabase as TablerDatabase,
  IconDots,
  IconFile as TablerFile,
  IconFiles as TablerFiles,
  IconLayoutDashboard,
  IconPlusMinus,
  IconSitemap,
  IconZoomIn as TablerZoomIn,
  IconZoomOut as TablerZoomOut,
  IconFilter as TablerFilter,
  IconFolder as TablerFolder,
  IconSelector,
  IconHistory as TablerHistory,
  IconKey as TablerKey,
  IconLayoutColumns,
  IconLayoutRows,
  IconLoader2,
  IconMaximize,
  IconMoodPlus,
  IconMessage,
  IconMessageFilled,
  IconMessageSparkle,
  IconMinimize,
  IconPaperclip as TablerPaperclip,
  IconPencil,
  IconPlayerStopFilled,
  IconPlus as TablerPlus,
  IconQuote as TablerQuote,
  IconRefresh as TablerRefresh,
  IconRestore,
  IconRobotFace,
  IconSearch as TablerSearch,
  IconSettings as TablerSettings,
  IconSettingsAutomation,
  IconShield as TablerShield,
  IconStopwatch as TablerStopwatch,
  IconArrowRight as TablerArrowRight,
  IconAdjustmentsHorizontal,
  IconGitBranch as TablerGitBranch,
  IconGitMerge,
  IconGitPullRequestClosed,
  IconGitPullRequestDraft,
  IconHourglass as TablerHourglass,
  IconBaselineDensitySmall,
  IconKeyboard as TablerKeyboard,
  IconTerminal2,
  IconTextWrap,
  IconTrash as TablerTrash,
  IconUpload as TablerUpload,
  IconWorld,
  IconX,
  type IconProps,
} from "@tabler/icons-react";
import type { ComponentType, SVGProps } from "react";
import type { RiskFlag } from "../api/types";

/**
 * Every icon in the app is a thin wrapper around a Tabler glyph
 * (24-unit grid, stroke 2, round caps/joins). Wrappers keep the original
 * contract: 12px by default, and any SVG prop (`width`/`height`, `className`,
 * `style`, `aria-*`) passes straight through to the `<svg>`.
 */

type P = SVGProps<SVGSVGElement>;

const SIZE = 12;

/** Wrap a Tabler component so it takes our `SVGProps` contract and defaults to 12px. */
const wrap = (Glyph: ComponentType<IconProps>) => (p: P) => (
  <Glyph size={SIZE} {...(p as IconProps)} />
);

export const IconKey = wrap(TablerKey);
export const IconDatabase = wrap(TablerDatabase);
export const IconConcurrency = wrap(IconArrowsExchange);
export const IconMoney = wrap(IconCoin);
export const IconExternal = wrap(IconWorld);
export const IconShield = wrap(TablerShield);

export const IconChevron = ({ open, ...p }: P & { open?: boolean }) => (
  <IconChevronRight
    size={SIZE}
    {...(p as IconProps)}
    style={{
      transition: "transform 120ms",
      transform: open ? "rotate(90deg)" : "none",
      ...p.style,
    }}
  />
);

export const IconClose = wrap(IconX);
export const IconArrowLeft = wrap(TablerArrowLeft);
export const IconWarning = wrap(IconAlertTriangle);
export const IconCheck = wrap(TablerCheck);
export const IconClock = wrap(TablerClock);
export const IconDownload = wrap(TablerDownload);
export const IconFileImport = wrap(TablerFileImport);
export const IconInbox = wrap(TablerInbox);
export const IconShare = wrap(TablerShare);
export const IconEye = wrap(TablerEye);
export const IconEyeOff = wrap(TablerEyeOff);
export const IconRefresh = wrap(TablerRefresh);
export const IconUpload = wrap(TablerUpload);
export const IconPlus = wrap(TablerPlus);
export const IconFile = wrap(TablerFile);
export const IconFolder = wrap(TablerFolder);
export const IconComment = wrap(IconMessage);

/**
 * Solid variant for tiny sizes (the diff-gutter comment bubble renders at
 * 9–10px, where a stroked outline turns to mush).
 */
export const IconCommentFilled = wrap(IconMessageFilled);

/** Stacked rows — unified diff. */
export const IconUnified = wrap(IconLayoutRows);

/** Two columns — side-by-side diff. */
export const IconSplit = wrap(IconLayoutColumns);

/** Text-wrap glyph: a line that turns back on itself. */
export const IconWrap = wrap(IconTextWrap);

/** Gear — opens the settings page. */
export const IconSettings = wrap(TablerSettings);

/** Speech bubble with a spark — the review chat panel. */
export const IconChat = wrap(IconMessageSparkle);

/** Quotation marks — attach something to the chat as a ref. */
export const IconQuote = wrap(TablerQuote);

/** Two stacked sheets — copy to clipboard. */
export const IconCopy = wrap(TablerCopy);

/** Prompt in a window — continue in a terminal. */
export const IconTerminal = wrap(IconTerminal2);

/** Three dots — overflow menu. */
export const IconMore = wrap(IconDots);

/** An open arc that spins — a job in flight. */
export const IconSpinner = ({ className, ...p }: P) => (
  <IconLoader2
    size={SIZE}
    {...(p as IconProps)}
    className={["animate-spin", className].filter(Boolean).join(" ")}
  />
);

/** Stop the reply in flight. */
export const IconStop = wrap(IconPlayerStopFilled);

/** Downward arrow — jump to the latest message. */
export const IconArrowDown = wrap(TablerArrowDown);

export const IconSearch = wrap(TablerSearch);

/** Bare chevron, pointing up or down — used by the search bar's prev/next. */
export const IconCaret = ({ up, ...p }: P & { up?: boolean }) =>
  up ? (
    <IconChevronUp size={SIZE} {...(p as IconProps)} />
  ) : (
    <IconChevronDown size={SIZE} {...(p as IconProps)} />
  );

/** Box with a lid — "put this row away". Struck through to bring it back. */
export const IconArchive = ({ out, ...p }: P & { out?: boolean }) =>
  out ? (
    <IconArchiveOff size={SIZE} {...(p as IconProps)} />
  ) : (
    <TablerArchive size={SIZE} {...(p as IconProps)} />
  );

/** Lightning bolt — the "fast" effort badge. */
export const IconBolt = wrap(TablerBolt);
export const IconHeart = wrap(TablerHeartFilled);

/** A flask — test files (the change mix's "tests"). */
export const IconTests = wrap(IconFlask);
export const IconFindingBug = wrap(IconBug);
export const IconFindingContract = wrap(IconPlugConnectedX);
export const IconFindingUntested = wrap(IconFlaskOff);
export const IconDeviation = wrap(IconHierarchyOff);
/** A book — documentation files. */
export const IconDocs = wrap(IconBook);

/** A cog with a play mark — machine output: the generated-files & lockfiles unit. */
export const IconGenerated = wrap(IconSettingsAutomation);

/** A clock with a counter-clockwise arrow — a unit's changelog (history). */
export const IconHistory = wrap(TablerHistory);

/** A stopwatch — how long an analysis run took (its stats popover). */
export const IconStopwatch = wrap(TablerStopwatch);
export const IconArrowRight = wrap(TablerArrowRight);
export const IconViewOptions = wrap(IconAdjustmentsHorizontal);
export const IconBranch = wrap(TablerGitBranch);
/** The PR's GitHub state on the home list: merged, closed, draft. */
export const IconMerged = wrap(IconGitMerge);
export const IconPrClosed = wrap(IconGitPullRequestClosed);
export const IconPrDraft = wrap(IconGitPullRequestDraft);
/** An hourglass — an analysis waiting its turn. */
export const IconHourglass = wrap(TablerHourglass);
/** Four close lines — the home list's compact rows. */
export const IconDensity = wrap(IconBaselineDensitySmall);
export const IconKeyboard = wrap(TablerKeyboard);

/** A barbell — the "heavy" effort badge. */
export const IconWeight = wrap(IconBarbell);

/** A bin — delete a message. */
export const IconTrash = wrap(TablerTrash);

/** A paperclip — attach a picture to a comment. */
export const IconPaperclip = wrap(TablerPaperclip);

/** A pencil — edit a sent message. */
export const IconEdit = wrap(IconPencil);

/** A counter-clockwise arrow — rewind the conversation to this point. */
export const IconRewind = wrap(IconRestore);

/** Four outward corner brackets — enter full screen. */
export const IconExpand = wrap(IconMaximize);

/** Four inward corner brackets — exit full screen. */
export const IconCollapse = wrap(IconMinimize);

/** A hooked arrow — reply to a thread. */
export const IconReply = wrap(IconArrowBackUp);
export const IconReact = wrap(IconMoodPlus);

/** A funnel — what a list shows. */
export const IconFilter = wrap(TablerFilter);

/** A small robot head — an AI reviewer. */
export const IconBot = wrap(IconRobotFace);
export const IconSend = wrap(TablerSend);
export const IconSwap = wrap(IconArrowsRightLeft);
export const IconGithub = wrap(TablerBrandGithub);
export const IconSparkles = wrap(TablerSparkles);

/**
 * Amp's wordmark ("amp", from ampcode.com's favicon), in the text color: the
 * one brand mark drawn here rather than taken from Tabler, which has none.
 * Sized by its height (12px by default); the width follows.
 */
export const IconAmp = ({ height = SIZE, ...p }: P) => (
  <svg viewBox="0 20 281 124" height={height} width={(Number(height) * 281) / 124} fill="currentColor" aria-hidden {...p}>
    <path d="M236.014 20C260.431 20.0001 280.602 37.4115 280.603 64.7432C280.602 93.5337 260.065 114.166 233.52 114.166C224.158 114.166 215.639 112.422 208.63 108.49C202.886 105.27 198.203 100.605 194.919 94.3379L188.115 141.822L187.946 143.016H174.214L174.448 141.423L191.772 22.4941H205.372L203.937 31.3369C212.143 23.8608 223.2 20.0002 236.014 20ZM47.082 20.1543C56.4435 20.1543 65.0012 21.8991 72.0488 25.8486C77.8222 29.0831 82.5323 33.7713 85.8271 40.085L88.1201 23.6924L88.2861 22.4932H101.863L89.1611 110.633L88.9873 111.826H75.4092L76.7227 102.855C68.5854 110.456 57.3981 114.323 44.5889 114.323C20.1709 114.323 0.000167223 96.9087 0 69.5771C0.000149745 40.7854 20.54 20.1549 47.082 20.1543ZM116.234 110.636L116.061 111.827H102.485L115.351 23.6855L115.521 22.4941H129.083L116.234 110.636ZM140.673 110.636L140.499 111.827H126.924L139.789 23.6855L139.96 22.4941H153.521L140.673 110.636ZM177.958 22.4941L165.108 110.636L164.935 111.827H151.36L164.225 23.6855L164.396 22.4941H177.958ZM48.4854 31.9844C27.8638 31.985 14.0133 48.3799 14.0127 68.9521C14.0127 77.7907 16.8094 86.1771 22.3145 92.334C27.7973 98.4657 36.0631 102.493 47.2402 102.493C67.8534 102.493 81.7122 85.9487 81.7129 65.3682C81.7129 55.4076 78.2493 47.0792 72.4131 41.2441C66.5794 35.4088 58.2871 31.9844 48.4854 31.9844ZM233.362 31.8291C212.749 31.8297 198.89 48.3716 198.89 68.9521C198.89 78.9123 202.356 87.2403 208.189 93.0742C214.023 98.9107 222.315 102.336 232.116 102.336C252.738 102.335 266.589 85.9407 266.59 65.3682C266.59 56.5296 263.795 48.1424 258.29 41.9863C252.807 35.8551 244.542 31.8291 233.362 31.8291Z" />
  </svg>
);
export const IconDock = wrap(IconLayoutSidebarRight);
/** A small window over a big one — float a panel over the page. */
export const IconPopOut = wrap(IconPictureInPictureOn);
/** A dash — minimize a floating window. */
export const IconMinimizeWindow = wrap(IconMinus);

export const RISK_META: Record<
  RiskFlag,
  { icon: (p: P) => JSX.Element; label: string }
> = {
  auth: { icon: IconKey, label: "auth" },
  migration: { icon: IconDatabase, label: "migration" },
  concurrency: { icon: IconConcurrency, label: "concurrency" },
  money: { icon: IconMoney, label: "money" },
  "external-call": { icon: IconExternal, label: "external call" },
  security: { icon: IconShield, label: "security" },
};

/** A luggage tag — set or change the PR's tag. */
export const IconTag = wrap(TablerTag);

/** Angle brackets — open the code in an editor. */
export const IconCode = wrap(TablerCode);
export const IconUnit = wrap(IconStack2);
/** A hunk: a stretch of a file's lines the diff changes. */
export const IconHunk = wrap(IconBracketsContain);
/** The PR view's sidebar tabs: the overview, and the files tree (Guide uses IconUnit). */
export const IconOverview = wrap(IconLayoutDashboard);
export const IconFiles = wrap(TablerFiles);
/** Lines added and removed: the toggle for line counts. */
export const IconLineCounts = wrap(IconPlusMinus);
export const IconDiagram = wrap(IconSitemap);
export const IconZoomIn = wrap(TablerZoomIn);
export const IconZoomOut = wrap(TablerZoomOut);
/** Up-and-down chevrons: open every hidden line of a gap in the diff. */
export const IconUnfold = wrap(IconSelector);
/** A control that cycles between views: the up/down mark of a select. */
export const IconCycle = wrap(IconSelector);
export const IconConcept = wrap(IconBook2);
