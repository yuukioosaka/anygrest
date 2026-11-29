const seen:any[] = [{kind:"column",column:"note",alias:"note"},{kind:"column",column:"data",alias:"note",jsonPath:{kind:"text",key:"note"}}];
const node:any = seen[0];
const name = (node.alias || node.jsonPath?.key || node.column).toLowerCase();
const clash = seen.some((other) => {
  if (other === node || other.kind !== "column") return false;
  if (other.jsonPath) return (other.alias || other.jsonPath.key).toLowerCase() === name;
  return (other.alias || other.column).toLowerCase() === name;
});
console.log(name, clash);
