# Figma Bound Variables - Supported Properties

This file documents all properties that can be bound to Figma variables via the `boundVariables` object.

## Layout & Dimensions

| Property | Type | Description |
|----------|------|-------------|
| `width` | Number | Node width |
| `height` | Number | Node height |
| `minWidth` | Number | Minimum width constraint |
| `maxWidth` | Number | Maximum width constraint |
| `minHeight` | Number | Minimum height constraint |
| `maxHeight` | Number | Maximum height constraint |

## Auto Layout (Padding & Spacing)

| Property | Type | Description |
|----------|------|-------------|
| `paddingLeft` | Number | Left padding |
| `paddingRight` | Number | Right padding |
| `paddingTop` | Number | Top padding |
| `paddingBottom` | Number | Bottom padding |
| `itemSpacing` | Number | Gap between items (primary axis) |
| `counterAxisSpacing` | Number | Gap between items (counter axis) |

## Corner Radius

| Property | Type | Description |
|----------|------|-------------|
| `topLeftRadius` | Number | Top-left corner radius |
| `topRightRadius` | Number | Top-right corner radius |
| `bottomLeftRadius` | Number | Bottom-left corner radius |
| `bottomRightRadius` | Number | Bottom-right corner radius |

## Stroke

| Property | Type | Description |
|----------|------|-------------|
| `strokeWeight` | Number | Uniform stroke weight |
| `strokeTopWeight` | Number | Top edge stroke weight |
| `strokeBottomWeight` | Number | Bottom edge stroke weight |
| `strokeLeftWeight` | Number | Left edge stroke weight |
| `strokeRightWeight` | Number | Right edge stroke weight |

## Paints (Fills & Strokes)

| Property | Type | Description |
|----------|------|-------------|
| `fills` | Paint[] | Fill paints (color can be bound per paint) |
| `strokes` | Paint[] | Stroke paints (color can be bound per paint) |

**Note:** For fills and strokes, bound variables is an array where each element corresponds to a paint in the paints array.

## Effects

| Property | Type | Description |
|----------|------|-------------|
| `effects` | Effect[] | Effects array (shadow color, blur radius can be bound) |

## Text Properties

| Property | Type | Description |
|----------|------|-------------|
| `fontFamily` | String | Font family name |
| `fontSize` | Number | Font size |
| `fontStyle` | String | Font style (italic, normal) |
| `fontWeight` | Number | Font weight |
| `letterSpacing` | Number | Letter spacing |
| `lineHeight` | Number/Object | Line height |
| `paragraphSpacing` | Number | Paragraph spacing |
| `paragraphIndent` | Number | Paragraph indentation |
| `characters` | String | Text content (text variables) |

## Visibility & Opacity

| Property | Type | Description |
|----------|------|-------------|
| `visible` | Boolean | Layer visibility |
| `opacity` | Number | Layer opacity (0-1) |

---

## Binding Structure

### Single Value Properties
```javascript
node.boundVariables = {
  paddingLeft: { id: "VariableID:xxx/yyy" },
  cornerRadius: { id: "VariableID:xxx/yyy" }
}
```

### Array Properties (Fills, Strokes, Effects)
```javascript
node.boundVariables = {
  fills: [
    { id: "VariableID:xxx/yyy" }  // First fill's color
  ],
  strokes: [
    { id: "VariableID:xxx/yyy" }  // First stroke's color
  ]
}
```

---

## Checking for Variable Bindings

```typescript
async function hasVariableBinding(node: SceneNode, property: string): Promise<boolean> {
  const boundVariables = (node as any).boundVariables;
  if (!boundVariables) return false;
  
  const binding = boundVariables[property];
  if (!binding) return false;
  
  // Handle array bindings
  if (Array.isArray(binding)) {
    return binding.length > 0 && binding[0]?.id;
  }
  
  return !!binding.id;
}
```

## Resolving Variable Names

```typescript
async function getVariableName(bindingId: string): Promise<string | null> {
  try {
    const variable = await figma.variables.getVariableByIdAsync(bindingId);
    return variable ? variable.name : null;
  } catch {
    return null;
  }
}
```
