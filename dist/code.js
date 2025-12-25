"use strict";
(() => {
  // src/code.ts
  figma.showUI(__html__, { width: 540, height: 600 });
  figma.ui.onmessage = async (msg) => {
    try {
      switch (msg.type) {
        case "scan":
          await handleScan(msg.mode || "selection");
          break;
        case "revert":
          if (msg.override) {
            await handleRevert(msg.override);
          }
          break;
        case "revert-all":
          if (msg.overrides) {
            await handleRevertAll(msg.overrides);
          }
          break;
        case "go-to-node":
          if (msg.nodeId) {
            await handleGoToNode(msg.nodeId);
          }
          break;
        case "debug":
          await handleDebug(msg.mode || "selection");
          break;
      }
    } catch (error) {
      sendError(error instanceof Error ? error.message : "Unknown error occurred");
    }
  };
  async function handleScan(mode) {
    let instances = [];
    if (mode === "selection") {
      const selection = figma.currentPage.selection;
      if (selection.length === 0) {
        sendMessage({ type: "no-selection" });
        return;
      }
      for (const node of selection) {
        instances.push(...collectInstances(node));
      }
    } else {
      instances = collectInstances(figma.currentPage);
    }
    if (instances.length === 0) {
      sendMessage({
        type: "scan-result",
        result: { totalInstances: 0, overrides: [], errors: [] }
      });
      return;
    }
    const result = await scanAllInstances(instances);
    sendMessage({ type: "scan-result", result });
  }
  function collectInstances(node) {
    const instances = [];
    if (node.type === "INSTANCE") {
      instances.push(node);
    } else if ("children" in node) {
      for (const child of node.children) {
        instances.push(...collectInstances(child));
      }
    }
    return instances;
  }
  async function scanAllInstances(instances) {
    mainCompCache.clear();
    const allOverrides = [];
    const errors = [];
    for (const instance of instances) {
      try {
        const overrides = await scanInstanceOverrides(instance);
        allOverrides.push(...overrides);
      } catch (error) {
        errors.push(`Error scanning ${instance.name}: ${error instanceof Error ? error.message : "Unknown error"}`);
      }
    }
    return {
      totalInstances: instances.length,
      overrides: allOverrides,
      errors
    };
  }
  async function scanInstanceOverrides(instance) {
    const overrides = [];
    const mainComponent = await instance.getMainComponentAsync();
    if (!mainComponent) {
      return overrides;
    }
    const isLibraryComponent = mainComponent.remote;
    const instanceOverrides = instance.overrides;
    if (!instanceOverrides || instanceOverrides.length === 0) {
      return overrides;
    }
    for (const override of instanceOverrides) {
      const nodeId = override.id;
      const overriddenFields = override.overriddenFields;
      const instanceNode = await figma.getNodeByIdAsync(nodeId);
      if (!instanceNode)
        continue;
      const mappedMainNode = await findCorrespondingNode(instanceNode, instance, mainComponent) || mainComponent;
      const swapInfo = await detectSlotSwap(instanceNode, mappedMainNode);
      if (swapInfo) {
        overrides.push({
          instanceId: instance.id,
          instanceName: instance.name,
          nodeId,
          nodePath: getNodePath(instanceNode, instance),
          property: "instanceSwap",
          originalValue: swapInfo.fromName,
          originalRaw: swapInfo.fromId,
          overriddenValue: swapInfo.toName,
          isLibraryComponent
        });
      }
      const baselineNode = await getCompareBaselineNode(instanceNode, mappedMainNode);
      if (!baselineNode)
        continue;
      const ignoredProperties = /* @__PURE__ */ new Set([
        "componentPropertyReferences",
        "exposedInstances",
        "mainComponent",
        "variantProperties",
        "componentProperties",
        "componentPropertyDefinitions"
      ]);
      const hasBoundVariablesOverride = overriddenFields.includes("boundVariables");
      const instanceBoundVars = instanceNode.boundVariables || {};
      const baselineBoundVars = baselineNode.boundVariables || {};
      const boundVarProps = /* @__PURE__ */ new Set([
        ...Object.keys(instanceBoundVars),
        ...Object.keys(baselineBoundVars)
      ]);
      if (hasBoundVariablesOverride) {
        const expandedOverrides = await expandBoundVariables(
          instanceNode,
          baselineNode,
          instance,
          nodeId,
          isLibraryComponent
        );
        overrides.push(...expandedOverrides);
      }
      const STYLE_BACKED = [
        ["effectStyleId", "effects"],
        ["fillStyleId", "fills"],
        ["strokeStyleId", "strokes"],
        ["gridStyleId", "layoutGrids"]
      ];
      const suppressFields = /* @__PURE__ */ new Set();
      for (const [styleIdField, rawField] of STYLE_BACKED) {
        if (!overriddenFields.includes(styleIdField))
          continue;
        if (!overriddenFields.includes(rawField))
          continue;
        const curStyle = await getPropertyValue(instanceNode, styleIdField);
        const baseStyle = await getPropertyValue(baselineNode, styleIdField);
        if (curStyle.displayValue !== baseStyle.displayValue) {
          suppressFields.add(rawField);
        }
      }
      for (const field of overriddenFields) {
        if (ignoredProperties.has(field))
          continue;
        if (field.startsWith("componentProperty"))
          continue;
        if (field === "boundVariables")
          continue;
        if (suppressFields.has(field))
          continue;
        if (hasBoundVariablesOverride && boundVarProps.has(field)) {
          continue;
        }
        try {
          const currentValue = await getPropertyValue(instanceNode, field);
          const originalValue = await getPropertyValue(baselineNode, field);
          if (currentValue.displayValue !== originalValue.displayValue) {
            overrides.push({
              instanceId: instance.id,
              instanceName: instance.name,
              nodeId,
              nodePath: getNodePath(instanceNode, instance),
              property: field,
              originalValue: originalValue.displayValue,
              originalRaw: originalValue.rawValue,
              overriddenValue: currentValue.displayValue,
              isLibraryComponent
            });
          }
        } catch (error) {
          console.error(`Error reading property ${field}:`, error);
        }
      }
    }
    return overrides;
  }
  function getNodePath(node, root) {
    const path = [];
    let current = node;
    while (current && current.id !== root.id) {
      if ("name" in current) {
        path.unshift(current.name);
      }
      current = current.parent;
    }
    return path.join(" > ") || node.name;
  }
  function buildPathSegments(target, root) {
    const segs = [];
    let current = target;
    while (current && current.id !== root.id) {
      const parent = current.parent;
      if (!parent || !("children" in parent))
        break;
      const idx = parent.children.findIndex((c) => c.id === current.id);
      if (idx === -1)
        break;
      segs.unshift({ idx, node: current });
      current = parent;
    }
    return segs;
  }
  var mainCompCache = /* @__PURE__ */ new Map();
  async function getResolvedMainComponent(inst) {
    if (mainCompCache.has(inst.id))
      return mainCompCache.get(inst.id);
    const mc = await inst.getMainComponentAsync();
    mainCompCache.set(inst.id, mc);
    return mc;
  }
  async function findCorrespondingNode(instanceNode, rootInstance, rootMainComponent) {
    if (instanceNode.id === rootInstance.id) {
      return rootMainComponent;
    }
    const path = buildPathSegments(instanceNode, rootInstance);
    let mainCursor = rootMainComponent;
    for (let i = 0; i < path.length; i++) {
      const { idx, node: instSideNode } = path[i];
      if (!("children" in mainCursor))
        return null;
      const mainChildren = mainCursor.children;
      if (idx >= mainChildren.length)
        return null;
      const mainChild = mainChildren[idx];
      const isLast = i === path.length - 1;
      if (isLast) {
        return mainChild;
      }
      if (instSideNode.type === "INSTANCE") {
        const resolved = await getResolvedMainComponent(instSideNode);
        if (!resolved)
          return null;
        mainCursor = resolved;
        continue;
      }
      mainCursor = mainChild;
    }
    return null;
  }
  async function detectSlotSwap(instanceNode, mainNode) {
    if (!mainNode)
      return null;
    if (instanceNode.type !== "INSTANCE")
      return null;
    const instMC = await instanceNode.getMainComponentAsync();
    if (!instMC)
      return null;
    if (mainNode.type === "INSTANCE") {
      const mainMC = await mainNode.getMainComponentAsync();
      if (mainMC && instMC.id !== mainMC.id) {
        return {
          isSwapped: true,
          fromName: mainMC.name,
          toName: instMC.name,
          fromId: mainMC.id,
          toId: instMC.id
        };
      }
    }
    return null;
  }
  async function getCompareBaselineNode(instanceNode, mainNode) {
    if (!mainNode)
      return null;
    if (instanceNode.type === "INSTANCE") {
      const instMC = await instanceNode.getMainComponentAsync();
      if (mainNode.type === "INSTANCE") {
        const mainMC = await mainNode.getMainComponentAsync();
        if (instMC && mainMC && instMC.id !== mainMC.id) {
          return instMC;
        }
      }
      if (instMC && mainNode.type !== "INSTANCE") {
        return instMC;
      }
    }
    return mainNode;
  }
  var BOUND_VARIABLE_PROPERTIES = [
    // Layout & Dimensions
    "width",
    "height",
    "minWidth",
    "maxWidth",
    "minHeight",
    "maxHeight",
    // Auto Layout (Padding & Spacing)
    "paddingLeft",
    "paddingRight",
    "paddingTop",
    "paddingBottom",
    "itemSpacing",
    "counterAxisSpacing",
    // Corner Radius
    "topLeftRadius",
    "topRightRadius",
    "bottomLeftRadius",
    "bottomRightRadius",
    // Stroke
    "strokeWeight",
    "strokeTopWeight",
    "strokeBottomWeight",
    "strokeLeftWeight",
    "strokeRightWeight",
    // Paints
    "fills",
    "strokes",
    // Effects
    "effects",
    // Text
    "fontFamily",
    "fontSize",
    "fontStyle",
    "fontWeight",
    "letterSpacing",
    "lineHeight",
    "paragraphSpacing",
    "paragraphIndent",
    "characters",
    // Visibility & Opacity
    "visible",
    "opacity"
  ];
  async function expandBoundVariables(instanceNode, mainNode, instance, nodeId, isLibraryComponent) {
    const overrides = [];
    const instanceBoundVars = instanceNode.boundVariables || {};
    const mainBoundVars = mainNode.boundVariables || {};
    const allProperties = /* @__PURE__ */ new Set([
      ...Object.keys(instanceBoundVars),
      ...Object.keys(mainBoundVars)
    ]);
    for (const property of allProperties) {
      if (!BOUND_VARIABLE_PROPERTIES.includes(property))
        continue;
      const instanceBinding = instanceBoundVars[property];
      const mainBinding = mainBoundVars[property];
      const instanceVarName = await getVariableNameFromBinding(instanceBinding);
      const mainVarName = await getVariableNameFromBinding(mainBinding);
      const instanceRawValue = instanceNode[property];
      const mainRawValue = mainNode[property];
      const instanceDisplay = instanceVarName ? instanceVarName : formatDisplayValue(instanceRawValue);
      const mainDisplay = mainVarName ? mainVarName : formatDisplayValue(mainRawValue);
      if (instanceDisplay !== mainDisplay) {
        const originalBindingId = getBindingId(mainBinding);
        overrides.push({
          instanceId: instance.id,
          instanceName: instance.name,
          nodeId,
          nodePath: getNodePath(instanceNode, instance),
          property,
          originalValue: mainDisplay,
          originalRaw: mainRawValue,
          originalBindingId,
          // Store binding ID for rebinding
          overriddenValue: instanceDisplay,
          isLibraryComponent
        });
      }
    }
    return overrides;
  }
  function getBindingId(binding) {
    if (!binding)
      return void 0;
    if (Array.isArray(binding)) {
      return binding[0] && binding[0].id ? binding[0].id : void 0;
    } else if (typeof binding === "object" && binding.id) {
      return binding.id;
    } else if (typeof binding === "string") {
      return binding;
    }
    return void 0;
  }
  function formatDisplayValue(value) {
    if (value === void 0 || value === null) {
      return "none";
    }
    if (typeof value === "number") {
      return String(value);
    }
    if (typeof value === "boolean") {
      return String(value);
    }
    if (typeof value === "string") {
      return value.length > 30 ? value.substring(0, 27) + "..." : value;
    }
    if (Array.isArray(value)) {
      return `[${value.length} items]`;
    }
    if (typeof value === "object") {
      return JSON.stringify(value).substring(0, 30);
    }
    return String(value);
  }
  async function getVariableNameFromBinding(binding) {
    if (!binding)
      return null;
    let bindingId;
    if (Array.isArray(binding)) {
      if (binding.length === 0)
        return null;
      bindingId = binding[0] && binding[0].id ? binding[0].id : void 0;
    } else if (typeof binding === "object" && binding.id) {
      bindingId = binding.id;
    } else if (typeof binding === "string") {
      bindingId = binding;
    }
    if (!bindingId)
      return null;
    try {
      const variable = await figma.variables.getVariableByIdAsync(bindingId);
      return variable ? variable.name : null;
    } catch (e) {
      return null;
    }
  }
  async function getPropertyValue(node, property) {
    const boundVariables = node.boundVariables;
    if (boundVariables) {
      if (boundVariables[property]) {
        const binding = boundVariables[property];
        const variableName = await resolveVariableBinding(binding);
        if (variableName) {
          return {
            displayValue: variableName,
            rawValue: node[property],
            variableName
          };
        }
      }
      const layoutProperties = [
        "paddingLeft",
        "paddingRight",
        "paddingTop",
        "paddingBottom",
        "itemSpacing",
        "counterAxisSpacing",
        "cornerRadius",
        "topLeftRadius",
        "topRightRadius",
        "bottomLeftRadius",
        "bottomRightRadius",
        "strokeWeight",
        "strokeTopWeight",
        "strokeBottomWeight",
        "strokeLeftWeight",
        "strokeRightWeight",
        "minWidth",
        "maxWidth",
        "minHeight",
        "maxHeight",
        "width",
        "height"
      ];
      if (layoutProperties.includes(property) && boundVariables[property]) {
        const binding = boundVariables[property];
        const variableName = await resolveVariableBinding(binding);
        if (variableName) {
          return {
            displayValue: variableName,
            rawValue: node[property],
            variableName
          };
        }
      }
    }
    const styleIdProperties = ["textStyleId", "fillStyleId", "strokeStyleId", "effectStyleId", "gridStyleId"];
    if (styleIdProperties.includes(property)) {
      const styleId = node[property];
      if (styleId && typeof styleId === "string" && styleId !== "") {
        try {
          const style = await figma.getStyleByIdAsync(styleId);
          if (style) {
            return {
              displayValue: style.name,
              rawValue: styleId
            };
          }
        } catch (e) {
        }
      }
      if (!styleId || styleId === "") {
        return { displayValue: "none", rawValue: styleId };
      }
    }
    const rawValue = node[property];
    const displayValue = await formatValueForDisplay(property, rawValue);
    return { displayValue, rawValue };
  }
  async function resolveVariableBinding(binding) {
    if (!binding)
      return null;
    let bindingId;
    if (Array.isArray(binding)) {
      bindingId = binding[0] && binding[0].id ? binding[0].id : void 0;
    } else if (typeof binding === "object" && binding.id) {
      bindingId = binding.id;
    } else if (typeof binding === "string") {
      bindingId = binding;
    }
    if (bindingId) {
      try {
        const variable = await figma.variables.getVariableByIdAsync(bindingId);
        if (variable) {
          return variable.name;
        }
      } catch (e) {
      }
    }
    return null;
  }
  async function formatValueForDisplay(property, value) {
    if (value === null || value === void 0) {
      return "none";
    }
    if ((property === "fills" || property === "strokes") && Array.isArray(value)) {
      if (value.length === 0)
        return "none";
      return value.map((paint) => formatPaint(paint)).join(", ");
    }
    if (property === "effects" && Array.isArray(value)) {
      if (value.length === 0)
        return "none";
      return value.map((effect) => effect.type).join(", ");
    }
    if (property === "fontSize" || property === "fontWeight" || property === "lineHeight") {
      if (typeof value === "object" && "value" in value) {
        return `${value.value}${value.unit === "PERCENT" ? "%" : "px"}`;
      }
      return String(value);
    }
    if (typeof value === "boolean") {
      return value ? "true" : "false";
    }
    if (typeof value === "number") {
      return Number.isInteger(value) ? String(value) : value.toFixed(2);
    }
    if (typeof value === "string") {
      return value.length > 50 ? value.substring(0, 47) + "..." : value;
    }
    if (typeof value === "object") {
      return JSON.stringify(value).substring(0, 50);
    }
    return String(value);
  }
  function formatPaint(paint) {
    if (paint.type === "SOLID") {
      const color = paint.color;
      const r = Math.round(color.r * 255);
      const g = Math.round(color.g * 255);
      const b = Math.round(color.b * 255);
      const hex = `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
      return hex.toUpperCase();
    }
    return paint.type;
  }
  async function handleRevert(override) {
    const node = await figma.getNodeByIdAsync(override.nodeId);
    if (!node) {
      sendError(`Node not found: ${override.nodeId}`);
      return;
    }
    await revertProperty(node, override.property, override.originalRaw, override.originalBindingId);
    sendMessage({ type: "revert-result", success: true, message: `Reverted ${override.property}` });
  }
  async function handleRevertAll(overrides) {
    let reverted = 0;
    let failed = 0;
    for (const override of overrides) {
      if (override.isLibraryComponent)
        continue;
      try {
        const node = await figma.getNodeByIdAsync(override.nodeId);
        if (node) {
          await revertProperty(node, override.property, override.originalRaw, override.originalBindingId);
          reverted++;
        } else {
          failed++;
        }
      } catch (error) {
        failed++;
      }
    }
    sendMessage({
      type: "revert-result",
      success: true,
      message: `Reverted ${reverted} properties${failed > 0 ? `, ${failed} failed` : ""}`
    });
  }
  async function revertProperty(node, property, value, bindingId) {
    if (bindingId) {
      try {
        const variable = await figma.variables.getVariableByIdAsync(bindingId);
        if (variable) {
          node.setBoundVariable(property, variable);
          return;
        }
      } catch (e) {
        console.log(`Could not rebind variable ${bindingId}, setting raw value instead`);
      }
    }
    try {
      const currentBoundVars = node.boundVariables;
      if (currentBoundVars && currentBoundVars[property]) {
        node.setBoundVariable(property, null);
      }
    } catch (e) {
      console.log(`Could not unbind variable for ${property}`);
    }
    let effectiveValue = value;
    if (effectiveValue === void 0 || effectiveValue === null) {
      if (BOUND_VARIABLE_PROPERTIES.includes(property)) {
        effectiveValue = 0;
      }
    }
    const asyncSetterMap = {
      // Style ID setters
      "textStyleId": "setTextStyleIdAsync",
      "fillStyleId": "setFillStyleIdAsync",
      "strokeStyleId": "setStrokeStyleIdAsync",
      "effectStyleId": "setEffectStyleIdAsync",
      "gridStyleId": "setGridStyleIdAsync",
      // Fill and stroke setters
      "fills": "setFillsAsync",
      "strokes": "setStrokesAsync",
      // Effect setter
      "effects": "setEffectsAsync",
      // Text node specific setters
      "characters": "setCharactersAsync",
      "fontName": "setFontNameAsync",
      "fontSize": "setFontSizeAsync",
      "fontWeight": "setFontWeightAsync",
      "textCase": "setTextCaseAsync",
      "textDecoration": "setTextDecorationAsync",
      "letterSpacing": "setLetterSpacingAsync",
      "lineHeight": "setLineHeightAsync",
      "paragraphIndent": "setParagraphIndentAsync",
      "paragraphSpacing": "setParagraphSpacingAsync",
      "textAlignHorizontal": "setTextAlignHorizontalAsync",
      "textAlignVertical": "setTextAlignVerticalAsync",
      // Range-based text setters (applied to entire text)
      "hyperlink": "setHyperlinkAsync",
      // Other async setters
      "vectorPaths": "setVectorPathsAsync",
      "cornerRadius": "setCornerRadiusAsync",
      "cornerSmoothing": "setCornerSmoothingAsync",
      "topLeftRadius": "setTopLeftRadiusAsync",
      "topRightRadius": "setTopRightRadiusAsync",
      "bottomLeftRadius": "setBottomLeftRadiusAsync",
      "bottomRightRadius": "setBottomRightRadiusAsync"
    };
    const asyncSetterName = asyncSetterMap[property];
    if (asyncSetterName && typeof node[asyncSetterName] === "function") {
      if (node.type === "TEXT") {
        const textNode = node;
        if (property === "fontName" && effectiveValue) {
          await figma.loadFontAsync(effectiveValue);
        } else if ([
          "fontSize",
          "fontWeight",
          "textCase",
          "textDecoration",
          "letterSpacing",
          "lineHeight",
          "characters"
        ].includes(property)) {
          if (typeof textNode.fontName !== "symbol") {
            await figma.loadFontAsync(textNode.fontName);
          }
        }
      }
      await node[asyncSetterName](effectiveValue);
    } else {
      if (node.type === "TEXT") {
        const textNode = node;
        if (typeof textNode.fontName !== "symbol") {
          await figma.loadFontAsync(textNode.fontName);
        }
      }
      node[property] = effectiveValue;
    }
  }
  function sendMessage(msg) {
    figma.ui.postMessage(msg);
  }
  function sendError(message) {
    figma.ui.postMessage({ type: "error", message });
  }
  async function handleGoToNode(nodeId) {
    const node = await figma.getNodeByIdAsync(nodeId);
    if (!node) {
      sendError(`Node not found: ${nodeId}`);
      return;
    }
    figma.currentPage.selection = [node];
    figma.viewport.scrollAndZoomIntoView([node]);
  }
  async function handleDebug(mode) {
    let instances = [];
    if (mode === "selection") {
      const selection = figma.currentPage.selection;
      if (selection.length === 0) {
        sendMessage({ type: "no-selection" });
        return;
      }
      for (const node of selection) {
        instances.push(...collectInstances(node));
      }
    } else {
      instances = collectInstances(figma.currentPage);
    }
    if (instances.length === 0) {
      sendMessage({
        type: "debug-result",
        debugData: { instances: [], totalNodes: 0, totalFields: 0 }
      });
      return;
    }
    const debugData = await collectDebugData(instances);
    sendMessage({ type: "debug-result", debugData });
  }
  async function collectDebugData(instances) {
    mainCompCache.clear();
    const debugInstances = [];
    let totalNodes = 0;
    let totalFields = 0;
    for (const instance of instances) {
      const mainComponent = await instance.getMainComponentAsync();
      const instanceOverrides = instance.overrides;
      if (!instanceOverrides)
        continue;
      const nodeOverrides = [];
      for (const override of instanceOverrides) {
        const node = await figma.getNodeByIdAsync(override.id);
        const fieldsWithValues = [];
        for (const field of override.overriddenFields) {
          let value = "unknown";
          if (node) {
            try {
              const propValue = await getPropertyValue(node, field);
              value = propValue.displayValue;
            } catch (e) {
              value = String(node[field] || "error");
            }
          }
          fieldsWithValues.push({ field, value });
        }
        let mainNodeId = null;
        let mainNodeName = null;
        const mainNodeFields = [];
        if (node && mainComponent) {
          const mainNode = await findCorrespondingNode(node, instance, mainComponent);
          if (mainNode) {
            mainNodeId = mainNode.id;
            mainNodeName = mainNode.name;
            for (const field of override.overriddenFields) {
              let value = "unknown";
              try {
                const propValue = await getPropertyValue(mainNode, field);
                value = propValue.displayValue;
              } catch (e) {
                value = String(mainNode[field] || "error");
              }
              mainNodeFields.push({ field, value });
            }
          }
        }
        nodeOverrides.push({
          nodeId: override.id,
          nodeName: node ? node.name : "Unknown",
          nodeType: node ? node.type : "Unknown",
          overriddenFields: fieldsWithValues,
          mainNodeId,
          mainNodeName,
          mainNodeFields
        });
        totalNodes++;
        totalFields += override.overriddenFields.length;
      }
      debugInstances.push({
        instanceId: instance.id,
        instanceName: instance.name,
        mainComponentName: mainComponent ? mainComponent.name : "Unknown",
        isLibrary: mainComponent ? mainComponent.remote : false,
        rawOverrides: nodeOverrides
      });
    }
    return {
      instances: debugInstances,
      totalNodes,
      totalFields
    };
  }
})();
