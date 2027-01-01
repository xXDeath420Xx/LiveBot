/*
 * Mix It Up command files (.miucommand) for the import tests.
 *
 * These fixtures were written from Mix It Up's public source models, NOT from a real export: nobody had an exported file at
 * hand. They follow the classes in MixItUp.Base (Model/Commands/CommandModelBase.cs and ChatCommandModel.cs, Model/Actions/*,
 * Model/Requirements/*, Model/User/UserRoles.cs) field by field, and the way the command editor saves a command
 * (Util/JSONSerializerHelper.cs: Json.NET with TypeNameHandling.Objects, so every object has "$type" with the assembly name
 * after a comma, enums are numbers and lists are plain arrays). Every name, id and text is invented.
 */

const type = (space, cls) => `MixItUp.Base.Model.${space}.${cls}, MixItUp.Base`;
/** An invented Guid: the same shape as Mix It Up's, with a number that tells them apart. */
export const guid = (n) => `5a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const NO_ID = '00000000-0000-0000-0000-000000000000';

/** ActionTypeEnum numbers (ActionModelBase.cs). The import goes by the class in "$type", as the source says to. */
const ACTION_NUMBER = { Chat: 1, Consumables: 2, ExternalProgram: 3, Input: 4, Overlay: 5, Sound: 6, Wait: 7, Counter: 8, TextToSpeech: 10, WebRequest: 11, Discord: 14,
    Conditional: 17, StreamingSoftware: 18, Command: 20, Moderation: 22, Random: 37, Script: 38, Group: 39, Repeat: 40 };
let nextId = 1000;

/** One action: ActionModelBase (ID, Name, Type, Enabled) and the fields of its own class. */
export const action = (kind, fields = {}) => ({ $type: type('Actions', `${kind}ActionModel`), ID: guid(nextId++), Name: kind, Type: ACTION_NUMBER[kind] ?? 0, Enabled: true, ...fields });

export const chat = (ChatText, over = {}) => action('Chat', { ChatText, SendAsStreamer: false, IsWhisper: false, WhisperUserName: null, ...over });
export const wait = (Amount) => action('Wait', { Amount });
/** CounterActionTypeEnum: Update 0, Reset 1, Set 2. */
export const counter = (CounterName, ActionType, Amount) => action('Counter', { CounterName, ActionType, Amount });
export const random = (Actions, over = {}) => action('Random', { Actions, Amount: '1', NoDuplicates: false, PersistNoDuplicates: false, ...over });
export const group = (Actions) => action('Group', { Actions });
/** SoundActionTypeEnum: PlaySound 0, StopAllSounds 1. */
export const sound = (FilePath, over = {}) => action('Sound', { ActionType: 0, FilePath, VolumeScale: 100, OutputDevice: null, WaitForFinish: false, ...over });
export const speech = (Text) => action('TextToSpeech', { ProviderType: 0, OutputDevice: null, OverlayEndpointID: NO_ID, Text, Voice: 'Fake Voice', Volume: 100, Pitch: 100, Rate: 100, SSML: false, WaitForFinish: false });
/** ModerationActionTypeEnum: TimeoutUser 0, PurgeUser 1, ClearChat 2, BanUser 3, UnbanUser 4, ModUser 5, UnmodUser 6, AddModerationStrike 7 ... */
export const moderation = (ActionType, over = {}) => action('Moderation', { ActionType, TargetUsername: null, TimeoutAmount: null, ModerationReason: null, ...over });
/** ConsumablesActionTypeEnum: AddToUser 0, SubtractFromUser 1, AddToSpecificUser 2, AddToAllChatUsers 3, SubtractFromSpecificUser 4, SubtractFromAllChatUsers 5, ResetForAllUsers 6, ResetForUser 7. */
export const consumable = (ActionType, over = {}) => action('Consumables', { CurrencyID: guid(77), InventoryID: NO_ID, StreamPassID: NO_ID, ActionType, Username: null, ItemName: null, Amount: '10',
    DeductFromUser: false, UserRoleToApplyTo: 100, UsersMustBePresent: true, ...over });
export const overlay = () => action('Overlay', { OverlayItemV3: { $type: type('Overlay', 'OverlayTextV3Model'), Text: 'Hello from the overlay' }, Duration: '5', EntranceAnimation: null, ExitAnimation: null, CustomAnimations: [],
    WidgetID: NO_ID, ShowWidget: false });
export const program = () => action('ExternalProgram', { FilePath: 'C:\\Tools\\confetti.exe', Arguments: '--loud', ShowWindow: false, ShellExecute: false, WaitForFinish: false, SaveOutput: false, TimeoutSeconds: 0 });
export const script = () => action('Script', { ActionType: 1, Script: 'print("hello")' });

const requirement = (kind, fields) => ({ $type: type('Requirements', `${kind}RequirementModel`), ...fields });
/** RoleRequirementModel. UserRoleEnum: User 100, Follower 300, Regular 400, TwitchVIP 500, Subscriber 600, Moderator 800, Streamer 900. StreamingPlatformTypeEnum: Twitch 2, All 99999. */
export const role = (UserRole, over = {}) => requirement('Role', { StreamingPlatform: 99999, UserRole, UserRoleList: [], SubscriberTier: 1, YouTubeMembershipLevelID: null, PatreonBenefitID: null, ...over });
/** CooldownRequirementModel. CooldownTypeEnum: Standard 0, PerPerson 1, Group 2, PerPersonGroup 3. */
export const cooldown = (Type, IndividualAmount, GroupName = null) => requirement('Cooldown', { Type, IndividualAmount, GroupName });
/** CurrencyRequirementModel. CurrencyRequirementTypeEnum: RequiredAmount 0, MinimumOnly 1, MinimumAndMaximum 2. */
export const price = (MinAmount, RequirementType = 0) => requirement('Currency', { CurrencyID: guid(77), RequirementType, MinAmount, MaxAmount: 0 });
export const rank = (RankName) => requirement('Rank', { RankSystemID: guid(78), RankName, MatchType: 0 });
export const inventory = () => requirement('Inventory', { InventoryID: guid(79), ItemID: guid(80), Amount: 1 });
export const threshold = (Amount, TimeSpan) => requirement('Threshold', { Amount, TimeSpan, RunForEachUser: false });
/** ArgumentsRequirementItemTypeEnum: the kind of each word; names become $name when AssignToSpecialIdentifiers is on. */
export const args = (names, AssignToSpecialIdentifiers = true) => requirement('Arguments', { Items: names.map((Name) => ({ $type: type('Requirements', 'ArgumentsRequirementItemModel'), Name, Type: 0, Optional: false })), AssignToSpecialIdentifiers });
export const settings = (DeleteChatMessageWhenRun) => requirement('Settings', { DeleteChatMessageWhenRun, DontDeleteChatMessageWhenRun: false, ShowOnChatContextMenu: false });
/** What a new chat command has before anything is changed: everyone, no cooldown. */
export const plain = () => [role(100), cooldown(0, 0), settings(false)];

/**
 * A chat command as the editor saves it: ChatCommandModel's own two fields, then CommandModelBase's. Triggers are kept without the
 * "!"; IncludeExclamation adds it (ChatCommandModel.GetFullTriggers).
 */
export function chatCommand({ n = 1, name = 'Hello', triggers = ['hello'], bang = true, wildcards = false, enabled = true, requirements = plain(), actions = [chat('Hello $username')], over = {} } = {}) {
    return {
        $type: type('Commands', 'ChatCommandModel'), IncludeExclamation: bang, Wildcards: wildcards,
        ID: guid(n), Name: name, Type: 1, IsEnabled: enabled, Unlocked: false, IsEmbedded: false, GroupName: null,
        Triggers: triggers, Requirements: { $type: type('Requirements', 'RequirementsSetModel'), Requirements: requirements }, Actions: actions,
        ...over,
    };
}
/** A command of another kind: CommandTypeEnum Event 2, Timer 3, ActionGroup 4, TwitchChannelPoints 7. */
export const otherCommand = (cls, Type, n, name) => ({ ...chatCommand({ n, name, triggers: [] }), $type: type('Commands', cls), Type, IncludeExclamation: undefined, Wildcards: undefined });

/** The text of a .miucommand file, indented as Json.NET does not: the import must not care. */
export const fileOf = (command) => Buffer.from(JSON.stringify(command, null, 2));
