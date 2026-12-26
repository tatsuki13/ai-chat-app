"use client";
import { Children, Fragment, cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { useLanguage } from "./language-context";

/** Translates only rendered UI labels. Components retain their type, key and
 * state. Raw conversations/facts must use data-preserve-language. Custom
 * components localize their own output; their operational props are untouched. */
export function localizeUi(node: ReactNode, t: (text: string) => string): ReactNode {
  if (typeof node === "string") return t(node);
  if (Array.isArray(node)) return node.map(child => localizeUi(child, t));
  if (!isValidElement(node)) return node;
  const element = node as ReactElement<Record<string, unknown>>;
  if (element.props["data-preserve-language"]) return element;
  if (typeof element.type !== "string" && (element.type as unknown) !== Fragment) return element;
  const props: Record<string, unknown> = {};
  for (const key of ["aria-label", "aria-description", "title", "placeholder", "alt"]) {
    if (typeof element.props[key] === "string") props[key] = t(element.props[key] as string);
  }
  if (element.props.children !== undefined) props.children = Children.map(element.props.children as ReactNode, child => localizeUi(child, t));
  return cloneElement(element, props);
}
export function useLocalizedUi() { const { t } = useLanguage(); return (node: ReactNode) => localizeUi(node, t); }
