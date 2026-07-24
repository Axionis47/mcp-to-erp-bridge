import { SaxesParser } from "saxes";

export const SOAP_NS = "http://schemas.xmlsoap.org/soap/envelope/";
export const INVOICE_NS = "urn:fde-demo:invoice-interface";
export const MAX_XML_BYTES = 64 * 1024;

type XmlElement = {
  namespace: string;
  name: string;
  children: XmlElement[];
  text: string;
};

function escapeXml(value: string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

export function invoiceFields(fields: Record<string, string | number>): string {
  return Object.entries(fields)
    .map(([name, value]) => `<inv:${name}>${escapeXml(String(value))}</inv:${name}>`)
    .join("");
}

export function envelope(body: string, header = ""): string {
  const soapHeader = header ? `<soap:Header>${header}</soap:Header>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="${SOAP_NS}" xmlns:inv="${INVOICE_NS}">` +
    `${soapHeader}<soap:Body>${body}</soap:Body></soap:Envelope>`;
}

export function parseEnvelope(xml: string) {
  const parser = new SaxesParser({ xmlns: true });
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  parser.on("doctype", () => { throw new Error("SOAP documents may not declare a DTD"); });
  parser.on("opentag", (tag) => {
    if (stack.length >= 24) throw new Error("SOAP nesting is too deep");
    const element = { namespace: tag.uri, name: tag.local, children: [], text: "" };
    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  parser.on("text", (text) => {
    const element = stack.at(-1);
    if (element) element.text += text;
  });
  parser.on("cdata", (text) => {
    const element = stack.at(-1);
    if (element) element.text += text;
  });
  parser.on("closetag", () => { stack.pop(); });
  parser.write(xml).close();

  if (root?.namespace !== SOAP_NS || root.name !== "Envelope") {
    throw new Error("Expected a SOAP 1.1 Envelope");
  }
  const body = child(root, "Body", SOAP_NS);
  if (body.children.length !== 1) throw new Error("Expected one SOAP operation");
  const header = root.children.find((element) => element.name === "Header" && element.namespace === SOAP_NS);
  return { operation: body.children[0], header };
}

export function child(parent: XmlElement, name: string, namespace = INVOICE_NS): XmlElement {
  const matches = parent.children.filter((element) => element.name === name && element.namespace === namespace);
  if (matches.length !== 1) throw new Error(`Invalid SOAP field: ${name}`);
  return matches[0];
}

export function field(parent: XmlElement, name: string, namespace = INVOICE_NS): string {
  const element = child(parent, name, namespace);
  if (element.children.length > 0) throw new Error(`Invalid SOAP field: ${name}`);
  return element.text.trim();
}
