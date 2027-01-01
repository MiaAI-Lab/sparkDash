import {
  ActivityIcon, BoltIcon, BotIcon, BoxIcon, ChartIcon, DiskIcon, GaugeIcon, GlobeIcon, KeyIcon, ListIcon,
  NetworkIcon, ServerIcon, TerminalIcon, ThermometerIcon, WrenchIcon,
} from "../ui/icons";

/** The names a plugin.json may use for `icon`; anything else shows the box. */
const PLUGIN_ICONS = new Map([
  ["activity", ActivityIcon], ["bolt", BoltIcon], ["bot", BotIcon], ["box", BoxIcon], ["chart", ChartIcon],
  ["disk", DiskIcon], ["gauge", GaugeIcon], ["globe", GlobeIcon], ["key", KeyIcon], ["list", ListIcon],
  ["network", NetworkIcon], ["server", ServerIcon], ["terminal", TerminalIcon], ["thermometer", ThermometerIcon],
  ["wrench", WrenchIcon],
]);

export function PluginIcon({ name, className }: { name: string | null; className?: string }) {
  const Icon = PLUGIN_ICONS.get(name ?? "") ?? BoxIcon;
  return <Icon className={className} />;
}
