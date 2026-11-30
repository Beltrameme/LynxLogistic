// Roles de un usuario interno, dentro de la ficha de Usuarios. Componente
// controlado: Usuarios guarda la selección junto con el resto de la ficha.
// Si todavía no hay ningún rol creado no muestra nada.
import React from "react";

export type AccessRoleOption = { id: number; name: string; description: string | null; permissions: string[] };

type UserRolesFieldProps = {
  roles: AccessRoleOption[];
  value: number[];
  onChange: (next: number[]) => void;
  disabled?: boolean;
  // Permisos de quien edita: un rol con algo que no tiene no se puede dar.
  grantable?: string[] | null;
};

export default function UserRolesField({ roles, value, onChange, disabled = false, grantable = null }: UserRolesFieldProps) {
  if (!roles.length) return null;
  const toggle = (id: number, checked: boolean) =>
    onChange(checked ? [...value.filter((v) => v !== id), id] : value.filter((v) => v !== id));

  const locked = (role: AccessRoleOption) =>
    grantable != null && !value.includes(role.id) && role.permissions.some((key) => !grantable.includes(key));

  return (
    <fieldset style={{ border: "1px solid var(--border)", borderRadius: "14px", padding: "12px 14px", margin: "16px 0 0 0" }}>
      <legend style={{ padding: "0 6px", fontSize: "13px", fontWeight: 600, color: "var(--text-primary)" }}>Roles</legend>
      <p style={{ margin: "0 0 10px 0", fontSize: "12px", color: "var(--text-secondary)", lineHeight: 1.5 }}>
        Cada rol suma sus permisos a los que la persona ya tiene por las casillas de arriba. No quita ninguno.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        {roles.map((role) => (
          <label key={role.id} style={{ display: "flex", gap: "8px", alignItems: "flex-start", fontSize: "14px", color: "var(--text-primary)", cursor: disabled ? "default" : "pointer" }}>
            <input
              type="checkbox"
              checked={value.includes(role.id)}
              disabled={disabled || locked(role)}
              onChange={(e) => toggle(role.id, e.target.checked)}
              style={{ marginTop: "3px" }}
            />
            <span>
              {role.name}
              <span style={{ display: "block", fontSize: "12px", color: "var(--text-secondary)" }}>
                {role.description || `${role.permissions.length} permiso${role.permissions.length === 1 ? "" : "s"}`}
                {locked(role) ? " · tiene permisos que vos no tenés" : ""}
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
